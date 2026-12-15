import { appendFile } from "node:fs/promises";
import * as os from "node:os";
import { join } from "node:path";
import type { AgentMessage } from "@oh-my-pi/pi-agent-core";
import type { AssistantMessage } from "@oh-my-pi/pi-ai";
import { logger, prompt, toError } from "@oh-my-pi/pi-utils";
import { renderPromptAsset } from "@oh-my-pi/pi-utils/prompt-assets";
import { cfgOffline } from "../config/auxiliary-model-policy";
import { NEOPROXY_PROVIDER_ID } from "../config/model-discovery";
import { buildLivePromptContext } from "../prompts/contexts";
import type { AgentSession } from "../session/agent-session";
import type { CustomMessageDelivery } from "../session/agent-session";
import type { AgentSessionEvent } from "../session/agent-session-events";
import { type CustomMessage, LIVE_DELEGATION_MESSAGE_TYPE, USER_INTERRUPT_LABEL } from "../session/messages";
import { getMessageEntryId } from "../session/message-entry-ids";
import { sharedAudioCapture } from "../stt/shared-audio-capture";
import {
	hasSpeechWords,
	type LiveDelegationDetails,
	LiveHandoffTranscript,
	renderDelegationEnvelope,
	resolveDelegationEnvelopeTemplate,
} from "./handoff-transcript";
import { buildLiveHistorySeed } from "./history-seed";
import { resolveLiveIngestSettings } from "./ingest-settings";
import { stripLiveKeyword } from "./keywords";
import { resolveLiveInstructions } from "./personas";
import agentFinalMessageTemplate from "./prompts/agent-final-message.md" with { type: "text" };
import backendNoticeTemplate from "./prompts/backend-notice.md" with { type: "text" };
import backendNoticeEndedTemplate from "./prompts/backend-notice-ended.md" with { type: "text" };
import codexFinalMessageTemplate from "./prompts/codex-final-message.md" with { type: "text" };
import delegationResultTemplate from "./prompts/delegation-result.md" with { type: "text" };
import eventGapTemplate from "./prompts/event-gap.md" with { type: "text" };
import operatorSharedMessageTemplate from "./prompts/operator-shared-message.md" with { type: "text" };
import operatorTurnAnswerTemplate from "./prompts/operator-turn-answer.md" with { type: "text" };
import operatorSubmittedMessageTemplate from "./prompts/operator-submitted-message.md" with { type: "text" };
import operatorTypedMessageTemplate from "./prompts/operator-typed-message.md" with { type: "text" };
import sessionInstructionsTemplate from "./prompts/session-instructions.md" with { type: "text" };
import {
	buildDelegationContextAppend,
	buildSessionClose,
	buildSessionContextAppend,
	CONTEXT_CHUNK_BYTES,
	chunkLiveContext,
	DEFAULT_LIVE_MODEL,
	type LiveContextChannel,
	type LiveClientMessage,
	type LiveServerEvent,
} from "./protocol";
import { OUTPUT_ACTIVE_LEVEL, OutputActivity } from "./output-activity";
import {
	type LiveDeliveryNotice,
	type LiveEndpoint,
	type LiveProvider,
	LiveTransport,
	resolveLiveEndpoint,
} from "./transport";
import { DEFAULT_LIVE_VOICE } from "./voices";

const MIN_BARGE_IN_LEVEL = 0.04;
const OUTPUT_ECHO_RATIO = 0.65;
const OUTPUT_SILENCE_MS = 250;
/** Quiet time after operator activity (speech or composer edits) before held voice-triggering context is delivered. */
const DEFAULT_SPEAKABLE_IDLE_MS = 10_000;
/** Minimum gap between reasoning narrations. Tests may shorten it. */
const DEFAULT_THINKING_FLUSH_MS = 3_000;
/** Voice-triggering items retained while the operator is active. Thinking and progress collapse to one slot each. */
const HELD_CONTEXT_CAP = 8;
const ALWAYS_DELIVER = (): boolean => true;
/** A held handoff whose voice agent never starts speaking releases after this grace. */
export const SPEECH_ONSET_GRACE_MS = 1_500;
/** After the voice agent's turn.done, at most this long for overlapping operator words to finish recognition. */
export const SPEECH_SETTLE_MS = 1_500;
/** How often a held handoff rechecks local playback after the voice agent finished its reply. */
const PLAYBACK_DRAIN_POLL_MS = 50;
/** A held reply with no wire output for this long counts as ended, so a lost turn.done can't strand it. */
export const SPEECH_HOLD_IDLE_MS = 10_000;
const LIVE_MODE_NOTICE_TYPE = "live-mode-notice";
const LIVE_MODE_ENDED_TYPE = "live-mode-ended";

/** A second delegate waiting for the authoritative final of its justifying words. */
interface DelegationContender {
	event: Extract<LiveServerEvent, { type: "delegation.created" }>;
	turn: number;
}

/** A server delegate parked by Hold or the quiet floor, with what decides it when the floor opens. */
interface ParkedVoiceDelegation {
	event: Extract<LiveServerEvent, { type: "delegation.created" }>;
	directAnswerTurn?: number;
	/** The voice agent's reply ended while this event was parked: on replay there is nothing to wait for. */
	replyEnded?: boolean;
	/** Last operator ledger turn when the event was parked; later turns with words can barge in. */
	afterTurn?: number;
	/** Local microphone overlap seen while parked; it carries into the hold on replay. */
	overlap?: boolean;
	/** End of the settle window opened at reply end for overlapping speech still being recognized. */
	settleUntil?: number;
	/** The settle window lapsed without a final; it stays closed. */
	settleLapsed?: boolean;
	/** Newest turn the parked request carries: a takeover's own words, else {@link afterTurn}. */
	claimThrough?: number;
	/** Ledger position at the last takeover; a later delegate needs words after it. */
	takeoverTurn?: number;
	contender?: DelegationContender;
}

function truncateToChunk(text: string): string {
	const chunks = chunkLiveContext(text);
	let item = chunks[0] ?? "";
	if (chunks.length > 1) {
		let units = [...item];
		while (units.length > 0 && Buffer.byteLength(units.join(""), "utf8") > CONTEXT_CHUNK_BYTES - 3) {
			units = units.slice(0, -4);
		}
		item = `${units.join("").trimEnd()}…`;
	}
	return item;
}

interface UserLedgerTurn {
	turn: number;
	text: string;
	/** Visible composer text controls routing; expanded document contents never do. */
	routingText?: string;
	final: boolean;
	claim?: number;
	blocked?: boolean;
	forcedDelegationId?: string;
	composerReceipt?: LiveComposerReceipt;
	delivering?: boolean;
	/** Began while a parked after-speech delegate could still be cancelled by it. */
	overlapsParked?: boolean;
}

type HeldContextKind = "report" | "thinking" | "progress" | "overflow-alert";

interface HeldContextItem {
	kind: HeldContextKind;
	send: () => void;
	onDiscard?: () => void;
}

/** Distinct states of a realtime call connection. */
export type LivePhase = "connecting" | "listening" | "working" | "speaking" | "muted" | "error";

/** Incremental or final transcript for one realtime conversational turn. */
export interface LiveTranscript {
	role: "user" | "assistant";
	text: string;
	/** Monotonic role-local turn number used to coalesce streaming updates. */
	turn: number;
	final: boolean;
}

export interface LiveComposerReceipt {
	id: number;
	turns: readonly number[];
}

export interface LiveComposerSubmission {
	text: string;
	/** Visible text, before attachment expansion, used only for routing. */
	routingText?: string;
	/** Editor-owned exact draft ranges to retire when the primary accepts this submission. */
	receipt?: LiveComposerReceipt;
	/** Only unchanged editor-owned turns remain voice-only after explicit composer edits. */
	voiceOnlyTurns?: readonly number[];
}

/** UI notifications emitted during a live session. */
export interface LiveSessionCallbacks {
	/** Reports connection and activity phase changes. */
	onPhase(phase: LivePhase): void;
	/** Reports clamped microphone and speaker RMS levels. */
	onLevels(input: number, output: number): void;
	/** Reports the latest available conversational transcript. */
	onTranscript(transcript: LiveTranscript | undefined): void;
	/** Reports one terminal stop, optionally carrying its cause. */
	onTerminal(error?: Error): void;
	/** Reports each update to an operator turn exactly as the handoff ledger records it: every
	 *  turn, repeats included, with the final text authoritative. Composer input follows this,
	 *  not the coalesced display transcript. */
	onUserSpeech?(speech: LiveTranscript): void;
	/** Delivered text. Turn ids retire spoken spans; editor receipt ids also retire captured typed/edited ranges.
	 * Without either scope, the entire composer was sent. */
	onSpeechSent?(text: string, turns?: readonly number[], composerReceipts?: readonly number[]): void;
	/** A non-terminal change in event delivery to show the operator (see {@link LiveDeliveryNotice}). */
	onDeliveryNotice?(notice: LiveDeliveryNotice): void;
}

/** Structural transport surface the controller needs (test seam). */
export type LiveTransportLike = Pick<LiveTransport, "connect" | "send" | "close" | "setMuted" | "pushAudio"> & {
	readonly sdpAnswer?: string;
	readonly provider?: LiveProvider;
	/** Native playback backlog; undefined when the call has no local playback. */
	playbackQueueStats?(): { queuedMs: number; droppedMs: number } | undefined;
	setOutputSuppressed?(suppressed: boolean): void;
	/** Cancel a sideband reconnection in progress. */
	stopRecovery?(): void;
};

/** Structural recorder surface the controller needs (test seam). */
export interface LiveRecorderLike {
	stop(): void;
}
/** Delivery parity with typed input: interrupt, non-cancelling steer, or follow-up at yield. */
export type LiveDelegationDelivery = "interrupt" | "steer" | "followUp";
/** When a voice agent's handoff is delivered: as soon as it is made, or once its utterance ends. */
export type LiveDelegationTiming = "immediate" | "after-speech";

/** Dependencies and presentation callbacks for a live session. */
export interface LiveSessionControllerOptions {
	/** Agent session that performs all delegated coding work. */
	session: AgentSession;
	/** UI callbacks for live session state. */
	callbacks: LiveSessionCallbacks;
	/** Extracts visible assistant text using the caller's normal UI rules. */
	extractAssistantText(message: AssistantMessage): string;
	/** Ingest seam: returns a transformed crew IRC body, or suppresses it. */
	ircRelayTransform?: (message: CustomMessage, body: string) => string | undefined;
	/** Recheck the current source gate when a held crew report is released. */
	ircRelayAllowed?: (message: CustomMessage) => boolean;
	/** Operator-configured handoff delivery, read once for each new delegation; defaults to steer. */
	delegationDelivery?: () => LiveDelegationDelivery;
	/** Whether the main agent is told, on its next turn, that this call started (read at start). */
	liveModeNotice?: () => boolean;
	/** Handoff template text; blank or undefined uses the `live/delegation-envelope.md` asset (read at dispatch). */
	delegationEnvelope?: () => string | undefined;
	/** `after-speech` holds a voice agent's handoff until its current utterance ends; defaults to `immediate`. */
	delegationTiming?: () => LiveDelegationTiming;
	/** In `after-speech`, operator words spoken over the voice agent cancel the held handoff; defaults to true. */
	delegationBargeIn?: () => boolean;
	/** A local composer dictation is recording right now; speech that starts meanwhile is its own. */
	dictationRecording?: () => boolean;
	/** Standalone Codex prompt for the transcript-aware command. */
	codexInstructions?: string;
	relayGates?: () => { reasoning: boolean; progress: boolean; finalAnswers: boolean };
	/** Realtime output voice, defaulting to sol. */
	voice?: string;
	/** Realtime model slug requested for the call, defaulting to {@link DEFAULT_LIVE_MODEL}. */
	model?: string;
	blockDelegateKeyword?: string;
	delegationKeywords?: () => { suppress: string; force: string };
	holdMode?: () => boolean;
	/** Trailing submission controls, shared by interactive and headless callers. */
	transcriptKeywords?: () => { submit: string; force: string; silenceMs: number };
	/** The visible composer owns matching; expanded content owns delivery. Undefined means it is locked. */
	composerText?: (expanded: boolean) => string | undefined;
	captureComposerExcludingTurns?: (turns: readonly number[]) => LiveComposerSubmission;
	quietFloorMs?: () => number;
	/** Test seam: quiet time after operator activity before held context sends; defaults to 10000 ms. */
	speakableIdleMs?: number;
	/** Test seam: minimum gap between reasoning narrations; defaults to 3000 ms. */
	thinkingFlushMs?: number;
	/** Test seam: builds the realtime transport; defaults to LiveTransport. */
	createTransport?(options: ConstructorParameters<typeof LiveTransport>[0]): LiveTransportLike;
	/** Test seam: builds the microphone recorder; defaults to the shared native capture. */
	createRecorder?(
		sampleRate: number,
		callback: (error: Error | null, samples: Float32Array) => void,
	): LiveRecorderLike;
	/** Caller-owned WebRTC audio; no host microphone or speaker is opened. */
	sdpOffer?: string;
}

function clampLevel(level: number): number {
	if (!Number.isFinite(level) || level <= 0) return 0;
	return Math.min(1, level);
}

function microphoneLevel(samples: Float32Array): number {
	if (samples.length === 0) return 0;
	let sumSquares = 0;
	for (let index = 0; index < samples.length; index += 1) {
		const sample = samples[index] ?? 0;
		sumSquares += sample * sample;
	}
	return clampLevel(Math.sqrt(sumSquares / samples.length));
}

export function currentUser(): { username: string; firstName: string } {
	let username = "user";
	try {
		const candidate = os.userInfo().username.trim();
		if (candidate) username = candidate;
	} catch {
		// Sandboxed runtimes may not expose OS account information.
	}
	const firstPart = username.split(/[._\-\s]+/).find(part => part.length > 0);
	return buildLivePromptContext(username, firstPart ?? "there");
}

/** How one `agent_end` settle drives the voice relay. */
export interface RelaySettleAction {
	/** Whether this settle carries an answer the relay must speak. */
	relay: boolean;
	/** Whether the delegation is finished and its id may be released. */
	closeDelegation: boolean;
}

/**
 * Classify an `agent_end` settle for the voice relay.
 *
 * A terminal settle ends the delegation and speaks its answer. A non-terminal
 * settle is normally a scheduling pause with no answer yet — but when background
 * async work is the only thing keeping the session alive, the main lane already
 * answered (`hasFinalResponse`). The caller is on a phone call and cannot wait for
 * subagents, so that answer is spoken immediately while the delegation stays open
 * to also relay the answer of the turn a later async delivery wakes.
 */
export function classifyRelaySettle(event: { isTerminal?: boolean; hasFinalResponse?: boolean }): RelaySettleAction {
	if (event.isTerminal !== false) return { relay: true, closeDelegation: true };
	return { relay: event.hasFinalResponse === true, closeDelegation: false };
}

/** Coordinates the realtime conversational surface with normal AgentSession turns. */
export class LiveSessionController {
	readonly #session: AgentSession;
	readonly #callbacks: LiveSessionCallbacks;
	readonly #extractAssistantText: (message: AssistantMessage) => string;
	readonly #voice: string;
	readonly #model: string;
	readonly #speakableIdleMs: number;
	readonly #blockDelegateKeyword: string;
	readonly #ircRelayTransform: (message: CustomMessage, body: string) => string | undefined;
	readonly #ircRelayAllowed: (message: CustomMessage) => boolean;
	readonly #liveModeNotice: () => boolean;
	readonly #delegationEnvelope: () => string | undefined;
	readonly #delegationTiming: () => LiveDelegationTiming;
	readonly #delegationBargeIn: () => boolean;
	/** Rendered live-mode notice and its per-call id, once staged for this call. */
	#notice: { id: string; text: string } | undefined;
	/** A handoff carrying the notice text ahead of its envelope was accepted, so the agent saw it. */
	#noticeCarried = false;
	/** Delivery of this call's queued notice; cancelled at stop while still unaccepted. */
	#noticeDelivery: CustomMessageDelivery | undefined;
	/** Grace, settle, or onset deadline of a handoff held for the voice agent's utterance. */
	#speechHoldTimer: NodeJS.Timeout | undefined;
	/** Local microphone input crossed the barge-in level while a handoff was held or parked. */
	#speechHoldOverlap = false;
	/**
	 * The voice agent's reply is open on the wire: output arrived and its turn.done has not. Unlike
	 * `#responding`, native speaker levels never open it, so a playback tail cannot reopen a reply.
	 */
	#replyOpen = false;
	/** First empty sample of the native playback drain, shared across parking and replay. */
	#playbackEmptySince: number | undefined;
	#parkedDrainTimer: NodeJS.Timeout | undefined;
	/** The overlap was decided (released, or its parked window lapsed); later speech can't reopen it. */
	#settleClosed = false;
	/** This hold's reply ended (turn.done, gap, idle ceiling or grace); from then on only finals decide. */
	#holdReplyEnded = false;
	/** Absolute end of a settle window a replayed parked delegate carried; a later window never outlasts it. */
	#settleDeadline: number | undefined;
	/** Newest ledger turn a handoff delivered to the main agent; 0 before any. */
	#deliveredThroughTurn = 0;
	/** Newest ledger turn with words that left the ledger (delivered, answered or accepted). */
	#retiredWordsTurn = 0;
	/** Position of the newest finalized dictation (between ledger turns); dictated text is never kept. */
	#dictatedAt = 0;
	/** Generation whose hold the pending timer belongs to; a stale timer never releases a newer hold. */
	#speechHoldGeneration = 0;
	readonly #dictationRecording: () => boolean;
	/** The live user turn that began while composer dictation recorded; latched through its final. */
	#dictationTurnOpen = false;
	/** Recognized text of the open dictation turn, assembled across chunks for the barge-in check. */
	#dictationText = "";
	readonly #handoffTranscript = new LiveHandoffTranscript();
	readonly #codexInstructions: string | undefined;
	#transcriptFlush: Promise<void> | undefined;
	readonly #delegationDelivery: () => LiveDelegationDelivery;
	readonly #serverDelegationIds = new Set<string>();
	readonly #delegationAliases = new Map<string, string>();
	readonly #relayGates: () => { reasoning: boolean; progress: boolean; finalAnswers: boolean };
	readonly #delegationKeywords: () => { suppress: string; force: string };
	#latestUtterance: UserLedgerTurn | undefined;
	readonly #holdMode: () => boolean;
	readonly #quietFloorMs: () => number;
	#holdReleased = false;
	#lastComposerWrite = Number.NEGATIVE_INFINITY;
	#voiceFloorTimer: NodeJS.Timeout | undefined;
	#deferredVoiceDelegation: ParkedVoiceDelegation | undefined;
	readonly #transcriptKeywords: (() => { submit: string; force: string; silenceMs: number }) | undefined;
	#transcriptKeywordTimer: NodeJS.Timeout | undefined;
	readonly #composerText: ((expanded: boolean) => string | undefined) | undefined;
	#lastKeywordSubmission: string | undefined;
	readonly #captureComposerExcludingTurns: ((turns: readonly number[]) => LiveComposerSubmission) | undefined;
	#suppressedResponse = false;
	readonly #sdpOffer: string | undefined;

	readonly #createTransport: (options: ConstructorParameters<typeof LiveTransport>[0]) => LiveTransportLike;
	readonly #createRecorder: (
		sampleRate: number,
		callback: (error: Error | null, samples: Float32Array) => void,
	) => LiveRecorderLike;
	#transport: LiveTransportLike | undefined;
	/** The custom server set by `live.endpoint`, resolved at start; unset uses automatic routing. */
	#endpoint: LiveEndpoint | undefined;
	readonly #transportAbort = new AbortController();
	#recorder: LiveRecorderLike | undefined;
	#unsubscribeSession: (() => void) | undefined;
	#sendChain: Promise<void> = Promise.resolve();
	#stopPromise: Promise<void> | undefined;
	#started = false;
	#stopped = false;
	#terminalEmitted = false;
	#failure: Error | undefined;
	#muted = false;
	#phase: LivePhase = "connecting";
	#inputLevel = 0;
	#outputLevel = 0;
	#outputSilenceTimer: NodeJS.Timeout | undefined;
	#outputSilenceDeadline = 0;
	#microphoneFrames = 0;
	#framesSent = 0;
	#framesDroppedAtGate = 0;
	#framesDroppedAtNativeQueue = 0;
	/** Last pair passed to `onLevels`; repeated identical levels are not re-emitted. */
	#emittedInputLevel = -1;
	#emittedOutputLevel = -1;
	#activeDelegationId: string | undefined;
	/** Earlier handoffs consumed into the same response as the active delegation. */
	#coConsumedDelegationIds: string[] = [];
	#awaitingDelegatedResponse = false;
	/**
	 * Last assistant message already relayed for the active delegation. A settle
	 * that pauses for background jobs relays the answer while the delegation stays
	 * open, so the next settle must not repeat an answer the caller already heard.
	 */
	#lastRelayedResponse: AgentMessage | undefined;
	/** Completed response awaiting either the next consumed handoff or the run's settle. */
	#completedResponse: AssistantMessage | undefined;
	/** Monotonic voice-handoff generation; the newest survivor owns dispatch. */
	#delegationGeneration = 0;
	/** Canonical controller-owned user turns awaiting or undergoing a handoff. */
	#userTurns = new Map<number, UserLedgerTurn>();
	/** Insertion-order tail of {@link #userTurns}. Partial updates land here. */
	#tailTurnNumber: number | undefined;
	/** Ledger turns already final and unclaimed when the voice agent began its current response:
	 *  the turns that response answers. Undefined while no response is under way. */
	#answeredTurns: number[] | undefined;
	/** Explicitly submitted turns, excluding any newer held draft arriving before the reply starts. */
	#releasedReplyTurns: number[] | undefined;
	/** The transport finished connecting; context sent before then waits in {@link #pendingOperatorText}. */
	#connected = false;
	/** Ledger number of a partial turn the operator retired from the composer; the rest of that
	 *  utterance is ignored so its authoritative final cannot re-enter the ledger. */
	#retiredPartialTurn: number | undefined;
	/** Voice-triggering context (reports, final answers, typed prompts) went out since the voice
	 *  agent's last response ended. A response that may be answering it retires no spoken turns. */
	#contextSinceResponse = false;
	/** The voice agent is mid-response (between its first output and its turn.done). */
	#responding = false;
	#pendingOperatorText: Array<{ message: LiveClientMessage; sent: (delivered: boolean) => void }> = [];
	/** The current main-agent turn came from an operator message sent with the destination `both`. */
	#operatorTurnPending = false;
	/** Reserved entry ids of operator messages sent with the destination `both`, until consumed. */
	readonly #audibleOperatorEntries = new Set<string>();
	/** An operator message (typed, RPC, queued) started the current main-agent turn without a handoff. */
	#silentOperatorTurn = false;
	/** The run delivered its answer at a pause; the next operator message starts a new route. */
	#answeredAtPause = false;
	#userLedgerTurn = 0;
	readonly #seenDelegationIds = new Set<string>();
	#pendingDelegation:
		| {
				id: string;
				generation: number;
				turns: number[];
				forced: boolean;
				delivery: LiveDelegationDelivery;
				dispatchEnabled: boolean;
				dispatching: boolean;
				/**
				 * Held for the voice agent's utterance (`after-speech`): `onset` until it starts
				 * speaking, `speaking` until its turn.done, `settling` while late operator words may
				 * still arrive. Abort, snapshot and send all wait for release.
				 */
				speechHold?: "onset" | "speaking" | "settling";
				contender?: DelegationContender;
				transcriptThrough?: number;
				/** This handoff carries the live-mode notice ahead of its envelope. */
				carriesNotice?: boolean;
		  }
		| undefined;
	#pendingDelivery: CustomMessageDelivery | undefined;
	/** Coalesced in-flight live abort, so rapid handoffs never overlap AgentSession.abort(). */
	#liveAbortPromise: Promise<void> | undefined;
	/**
	 * Expected obsolete aborted settles, one per live-handoff abort. Consumed by
	 * the matching `agent_end` whose assistant message has stopReason "aborted".
	 * Covers the bounded drain's timeout tail: a late settle from the torn-down
	 * turn must not relay into — or close — the newly claimed delegation, which
	 * would leave the genuine answer with nowhere to go.
	 */
	#expectedAbortedSettles = 0;
	/** Chars of the current assistant message's thinking already narrated to the voice surface. */
	#thinkingRelayedLength = 0;
	#lastThinkingFlushAt = 0;
	#thinkingFlushMs = DEFAULT_THINKING_FLUSH_MS;
	/**
	 * Voice-triggering context (crew reports, reasoning narration, final answers) held while the
	 * operator is speaking or editing the composer, in arrival order. Anything delivered then
	 * would make the voice agent talk over the operator and lose the in-progress utterance.
	 */
	#heldContext: HeldContextItem[] = [];
	#speakableIdleDeadline = 0;
	#speakableIdleTimer: NodeJS.Timeout | undefined;
	/** Serialized persistence tail for the live-transcript artifact (order + no double allocation). */
	#transcriptLogChain: Promise<void> = Promise.resolve();
	/** undefined = not yet allocated; null = permanently unavailable. */
	#transcriptLogPath: string | undefined | null;
	#userTranscript = "";
	#assistantTranscript = "";
	#userTranscriptFinal = false;
	#assistantTranscriptFinal = false;
	#userTranscriptTurn = 0;
	#assistantTranscriptTurn = 0;
	#lastTranscript: LiveTranscript | undefined;
	readonly #outputActivity = new OutputActivity(() =>
		this.#guardEvent(() => {
			if (!this.#activeDelegationId) this.#refreshAudioPhase();
		}),
	);

	constructor(options: LiveSessionControllerOptions) {
		this.#session = options.session;
		this.#callbacks = options.callbacks;
		this.#extractAssistantText = options.extractAssistantText;
		this.#voice = options.voice?.trim() || DEFAULT_LIVE_VOICE;
		this.#model = options.model ?? DEFAULT_LIVE_MODEL;
		this.#blockDelegateKeyword = options.blockDelegateKeyword ?? "";
		this.#ircRelayTransform = options.ircRelayTransform ?? ((_, body) => body);
		this.#ircRelayAllowed = options.ircRelayAllowed ?? (() => true);
		this.#liveModeNotice = options.liveModeNotice ?? (() => false);
		this.#delegationEnvelope = options.delegationEnvelope ?? (() => undefined);
		this.#delegationTiming = options.delegationTiming ?? (() => "immediate");
		this.#delegationBargeIn = options.delegationBargeIn ?? (() => true);
		this.#dictationRecording = options.dictationRecording ?? (() => false);
		this.#codexInstructions = options.codexInstructions;
		this.#delegationDelivery = options.delegationDelivery ?? (() => "steer");
		this.#relayGates = options.relayGates ?? (() => ({ reasoning: true, progress: true, finalAnswers: true }));
		this.#delegationKeywords = options.delegationKeywords ?? (() => ({ suppress: "", force: "" }));
		this.#holdMode = options.holdMode ?? (() => false);
		this.#transcriptKeywords = options.transcriptKeywords;
		this.#composerText = options.composerText;
		this.#captureComposerExcludingTurns = options.captureComposerExcludingTurns;
		this.#quietFloorMs = options.quietFloorMs ?? (() => 0);
		const speakableIdleMs = options.speakableIdleMs;
		this.#speakableIdleMs =
			typeof speakableIdleMs === "number" && Number.isFinite(speakableIdleMs) && speakableIdleMs >= 0
				? speakableIdleMs
				: DEFAULT_SPEAKABLE_IDLE_MS;
		const thinkingFlushMs = options.thinkingFlushMs;
		this.#thinkingFlushMs =
			typeof thinkingFlushMs === "number" && Number.isFinite(thinkingFlushMs) && thinkingFlushMs >= 0
				? thinkingFlushMs
				: DEFAULT_THINKING_FLUSH_MS;
		this.#createTransport = options.createTransport ?? (transportOptions => new LiveTransport(transportOptions));
		this.#createRecorder = options.createRecorder ?? sharedAudioCapture;
		this.#sdpOffer = options.sdpOffer;
	}

	/** Current realtime call phase. */
	get phase(): LivePhase {
		return this.#phase;
	}

	/** Whether microphone input is currently muted. */
	get muted(): boolean {
		return this.#muted;
	}

	/** Canonical user turns still awaiting a handoff or an answer. */
	pendingUserTurnCount(): number {
		return this.#userTurns.size;
	}

	/** Voice-triggering items held while the operator is active. */
	heldContextCount(): number {
		return this.#heldContext.length;
	}

	/**
	 * SDP answer for the caller's peer in an `sdpOffer` session. It exists as soon as the offer is
	 * signaled, before the control socket connects, so apply it only after `start()` resolves.
	 */
	get sdpAnswer(): string | undefined {
		return this.#transport?.sdpAnswer;
	}

	/** Connects the realtime surface and starts microphone streaming (or, with `sdpOffer`, only signaling). */
	async start(): Promise<void> {
		if (this.#stopped) {
			throw (
				this.#failure ?? new Error("This live session has already stopped; create a new controller to reconnect.")
			);
		}
		if (this.#started) return;
		this.#started = true;
		this.#emitPhase("connecting", true);
		this.#emitTranscript(undefined);
		if (this.#stopped) {
			throw this.#failure ?? new Error("The live session stopped while starting.");
		}

		try {
			this.#endpoint = await resolveLiveEndpoint(this.#session.settings);
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while starting.");
			}
			this.#assertProviderAllowed();
			const user = currentUser();
			const userContext = { ...user, user_first_name: user.firstName };
			const cwd = this.#session.sessionManager.getCwd();
			const instructions =
				this.#codexInstructions !== undefined
					? prompt.render(this.#codexInstructions, userContext)
					: renderPromptAsset(
							"live/session-instructions.md",
							sessionInstructionsTemplate,
							{
								personaInstructions: prompt.render(
									await resolveLiveInstructions(undefined, cwd, this.#session.settings),
									userContext,
								),
							},
							{ cwd },
						);
			const historySettings = await resolveLiveIngestSettings(
				undefined,
				this.#codexInstructions !== undefined,
				this.#session.settings,
			);
			const history = historySettings.seedHistory
				? buildLiveHistorySeed(
						this.#session.messages,
						historySettings.seedHistoryTokens,
						this.#session.sessionManager.getCwd(),
					)
				: [];
			const transport = this.#createTransport({
				authStorage: this.#session.modelRegistry.authStorage,
				endpoint: this.#endpoint,
				modelRegistry: this.#session.modelRegistry,
				canUseProvider: provider => this.#canUseProvider(provider),
				sessionId: this.#session.sessionId,
				instructions,
				voice: this.#voice,
				model: this.#model,
				sdpOffer: this.#sdpOffer,
				signal: this.#transportAbort.signal,
				callbacks: {
					onEvent: event => this.#guardEvent(() => this.#handleLiveEvent(event)),
					onOutputLevel: level => this.#guardEvent(() => this.#handleOutputLevel(level)),
					onDeliveryNotice: notice => this.#guardEvent(() => this.#handleDeliveryNotice(notice)),
				},
			});
			// Stop may have finished while persona/settings loaded, before it could own this transport.
			if (this.#stopped) {
				await transport.close();
				throw this.#failure ?? new Error("The live session stopped while loading settings.");
			}
			this.#transport = transport;
			// Prepared before connect: a handoff made while connecting already carries the notice.
			this.#prepareLiveModeNotice();
			this.refreshTurnGate();
			await transport.connect();
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped while connecting.");
			}
			this.#assertProviderAllowed();
			// Seed before queued operator input or microphone capture can begin a live turn.
			for (const chunk of history) {
				if (!(await this.#queueSend(buildSessionContextAppend(chunk, "commentary")))) {
					throw this.#failure ?? new Error("The live session stopped while seeding history.");
				}
			}
			this.#connected = true;
			this.#stageLiveModeNotice();
			const queued = this.#pendingOperatorText;
			this.#pendingOperatorText = [];
			for (const { message, sent } of queued) void this.#queueSend(message).then(sent);
			this.#unsubscribeSession = this.#session.subscribe(event =>
				this.#guardEvent(() => this.#handleSessionEvent(event)),
			);
			if (this.#muted) await transport.setMuted(true);
			if (this.#stopped) {
				throw this.#failure ?? new Error("The live session stopped before recording began.");
			}
			if (this.#sdpOffer !== undefined) {
				this.#refreshAudioPhase();
				return;
			}
			const recorder = this.#createRecorder(16_000, (error, samples) => {
				if (error) {
					this.#reportFailure(error);
					return;
				}
				this.#handleMicrophoneAudio(samples);
			});
			if (this.#stopped) {
				try {
					recorder.stop();
				} catch {
					// Preserve the failure that stopped startup.
				}
				throw this.#failure ?? new Error("The live session stopped while recording began.");
			}
			this.#recorder = recorder;
			this.#refreshAudioPhase();
		} catch (cause) {
			const error = toError(cause);
			this.#reportFailure(error);
			await this.stop();
			throw error;
		}
	}

	/** Toggles microphone capture while leaving output and the session connected. */
	toggleMute(): void {
		if (this.#stopped) return;
		this.#muted = !this.#muted;
		// Remote audio reports no levels, so a mute must not emit a `(0, 0)` pair either.
		if (this.#muted && this.#sdpOffer === undefined) {
			this.#inputLevel = 0;
			this.#emitLevels();
		}
		this.#refreshAudioPhase();
		const transport = this.#transport;
		if (transport) {
			void transport.setMuted(this.#muted).catch(cause => this.#reportFailure(toError(cause)));
		}
	}

	/** Stops recording, closes the live session, and emits one terminal callback. */
	stop(): Promise<void> {
		if (!this.#stopPromise) this.#stopPromise = this.#stop();
		return this.#stopPromise;
	}

	async #stop(): Promise<void> {
		// Stop owns the final receipt report; invalidate any acceptance continuation still queued.
		this.#delegationGeneration += 1;
		// A handoff still in flight either never starts, or already belongs to the main agent; in
		// that case retire its speech from the composer now, while the caller still listens.
		const pending = this.#pendingDelegation;
		if (pending?.dispatching && this.#pendingDelivery && !this.#pendingDelivery.cancel()) {
			if (pending.transcriptThrough !== undefined) this.#handoffTranscript.accept(pending.transcriptThrough);
			if (pending.carriesNotice) this.#noticeCarried = true;
			const turns = this.#deleteTurns(turn => turn.claim === pending.generation);
			this.#acceptSpeech(
				turns
					.map(turn => turn.text)
					.join("\n\n")
					.trim(),
				pending.forced,
				turns,
			);
		} else {
			this.#pendingDelivery?.cancel();
		}
		this.#pendingDelegation = undefined;
		this.#pendingDelivery = undefined;
		this.#clearSpeechHold();
		clearTimeout(this.#parkedDrainTimer);
		this.#parkedDrainTimer = undefined;
		this.#stopped = true;
		// The notice is best-effort: nothing about it may keep the call from being torn down.
		let announceEnd = false;
		try {
			announceEnd = this.#withdrawLiveModeNotice();
		} catch (cause) {
			logger.warn("Live mode notice withdrawal failed", { error: toError(cause).message });
		}
		if (
			this.#phase === "connecting" ||
			(cfgOffline.get(this.#session.settings) && this.#session.model?.provider !== "openai-codex")
		) {
			this.#transportAbort.abort();
		}
		clearTimeout(this.#voiceFloorTimer);
		this.#voiceFloorTimer = undefined;
		clearTimeout(this.#transcriptKeywordTimer);
		this.#transcriptKeywordTimer = undefined;
		this.#deferredVoiceDelegation = undefined;
		this.#completedResponse = undefined;
		this.#coConsumedDelegationIds.length = 0;
		this.#awaitingDelegatedResponse = false;
		clearTimeout(this.#outputSilenceTimer);
		this.#outputSilenceTimer = undefined;
		clearTimeout(this.#speakableIdleTimer);
		this.#speakableIdleTimer = undefined;
		this.#speakableIdleDeadline = 0;
		for (const item of this.#heldContext) item.onDiscard?.();
		this.#heldContext = [];
		for (const { sent } of this.#pendingOperatorText) sent(false);
		this.#pendingOperatorText = [];
		this.#outputActivity.dispose();
		this.#unsubscribeSession?.();
		this.#unsubscribeSession = undefined;
		// Flush a mid-utterance user transcript (VAD-split or aborted turn) so the
		// literal every-utterance guarantee covers interrupted speech, then drain
		// pending transcript writes before teardown.
		if (this.#userTranscript && !this.#userTranscriptFinal) {
			this.#recordLiveTranscript("user", this.#userTranscript, false);
		}
		let cleanupError: Error | undefined;

		const recorder = this.#recorder;
		this.#recorder = undefined;
		if (recorder) {
			try {
				recorder.stop();
			} catch (cause) {
				cleanupError = toError(cause);
			}
		}
		this.#recordAudioDropSummary();
		await this.#transcriptLogChain;
		await this.#transcriptFlush;
		await this.#flushHandoffTranscript(true);

		// Pending sends and session.close must not wait out a sideband reconnection.
		this.#transport?.stopRecovery?.();
		await this.#sendChain;
		const transport = this.#transport;
		this.#transport = undefined;
		if (transport) {
			try {
				if (
					!this.#transportAbort.signal.aborted &&
					(!cfgOffline.get(this.#session.settings) || this.#session.model?.provider === "openai-codex")
				) {
					await transport.send(buildSessionClose());
				}
			} catch (cause) {
				// A graceful close is best-effort: with no channel left, closing the transport ends the call.
				logger.debug("Live session.close was not sent", { error: toError(cause).message });
			}
			try {
				this.#transportAbort.abort();
				await transport.close();
			} catch (cause) {
				cleanupError ??= toError(cause);
			}
		}
		if (announceEnd) this.#announceLiveModeEnded();

		if (cleanupError) this.#emitPhaseSafely("error");
		this.#emitTerminal(cleanupError);
	}

	#guardEvent(handler: () => void): void {
		if (this.#stopped) return;
		try {
			handler();
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#handleLiveEvent(event: LiveServerEvent, serverCreated = true): void {
		if (event.type === "delegation.created" && serverCreated) {
			this.#serverDelegationIds.add(event.item.id);
			// An active hold still owns its overlap when a partial closes the quiet floor again.
			if (this.#pendingDelegation?.contender?.event.item.id === event.item.id) return;
			if (!this.#deferredVoiceDelegation && this.#waitForHeldContender(event)) return;
		}
		const assistantOutput =
			event.type === "output_transcript.added" ||
			event.type === "output_audio.delta" ||
			(event.type === "turn.done" && event.turn.role === "assistant");
		if (event.type === "delegation.created" && this.#voiceTurnBlocked()) {
			const parked = this.#deferredVoiceDelegation;
			// After-speech keeps one parked route; immediate timing keeps the latest routing id, as before.
			if (parked && parked.directAnswerTurn === undefined && this.#delegationTiming() === "after-speech") {
				if (
					parked.event.item.id === event.item.id ||
					parked.contender?.event.item.id === event.item.id ||
					this.#seenDelegationIds.has(event.item.id)
				)
					return;
				const afterTurn = parked.afterTurn ?? 0;
				// New words count from the last takeover, so a third delegate can't steal the second's route.
				const sinceTurn = parked.takeoverTurn ?? afterTurn;
				// Only finalized words a handoff may carry give a takeover authority; blocked or
				// direct-address words don't. Words still partial decide once they finalize.
				const newer = (turn: UserLedgerTurn) =>
					turn.turn > sinceTurn && turn.claim === undefined && hasSpeechWords(turn.text);
				const newWords = this.#turnsWhere(turn => newer(turn) && turn.final && this.#mayDelegateTurn(turn)).length;
				const open = this.#turnsWhere(turn => newer(turn) && !turn.final).at(-1);
				if (serverCreated && !newWords && open) {
					this.#awaitContender(parked, event, open.turn);
					return;
				}
				if (serverCreated && !newWords) {
					this.#seenDelegationIds.add(event.item.id);
					// The parked delegate carries the same words once the floor opens, including a
					// takeover's words still being recognized.
					const outcome = this.#duplicateOutcome(parked.takeoverTurn ?? parked.claimThrough ?? afterTurn);
					// The voice agent's delegate for words a parked force keyword routes is that route:
					// the first such delegate becomes its alias, but only when those words are still its
					// newest; any other is told where its words stand.
					if (
						!this.#serverDelegationIds.has(parked.event.item.id) &&
						!this.#delegationAliases.has(parked.event.item.id) &&
						outcome === "pending"
					) {
						this.#delegationAliases.set(parked.event.item.id, event.item.id);
						return;
					}
					this.#sendDelegationResult(event.item.id, outcome);
					return;
				}
				this.#takeOverParked(parked, event);
				return;
			}
			// A stale or rejected routing id never takes the parked slot from a fresh handoff.
			if (this.#seenDelegationIds.has(event.item.id)) return;
			this.#deferredVoiceDelegation = { event, afterTurn: this.#userLedgerTurn };
			return;
		}

		if (assistantOutput && this.#voiceOutputBlocked()) {
			this.#suppressedResponse = true;
			// Suppressed output still ends the utterance a held handoff waits for.
			if (event.type === "turn.done") {
				this.#replyOpen = false;
				this.#noteUtteranceEnd();
			}
			return;
		}
		switch (event.type) {
			case "session.started":
				// Mute wins over server-driven phases: a remote peer treats any other phase as unmuted.
				this.#refreshAudioPhase();
				break;
			case "output_audio.delta":
				// After-speech only: remote calls report no output level, so wire audio starts the
				// voice agent's reply for a held handoff. Immediate timing ignores it, as before.
				if (this.#delegationTiming() !== "after-speech") break;
				this.#noteSpeechOnset();
				this.#noteResponseStart();
				break;
			case "session.updated":
			case "unknown":
				break;
			case "input_transcript.added":
				this.#recordLiveTranscript("user", event.item.text, false);
				this.#handoffTranscript.delta("user", event.item.text);
				this.#ingestUserTurn(event.item.text, false);
				this.#addTranscript("user", event.item.text);
				break;
			case "output_transcript.added":
				this.#handoffTranscript.delta("assistant", event.item.text);
				this.#noteSpeechOnset();
				this.#noteResponseStart();
				this.#addTranscript("assistant", event.item.text);
				break;
			case "turn.done":
				this.#recordLiveTranscript(event.turn.role, event.turn.transcript, true);
				// User turns settle into the handoff transcript once routing knows their final text.
				if (event.turn.role === "user") this.#ingestUserTurn(event.turn.transcript, true);
				else {
					this.#handoffTranscript.assistantDone(event.turn.transcript);
					this.#replyOpen = false;
					this.#noteResponseStart();
					this.#retireAnsweredTurns();
					this.#noteUtteranceEnd();
				}
				this.#finishTranscript(event.turn.role, event.turn.transcript);
				void this.#flushHandoffTranscript(false);
				break;
			case "delegation.created":
				// This response hands the operator's words off rather than answering them.
				this.#answeredTurns = undefined;
				void this.#handleDelegation(event).catch(cause => this.#reportFailure(toError(cause)));
				break;
			case "error":
				this.#reportFailure(new Error(event.message));
				break;
		}
	}

	/**
	 * A second delegate with new finalized words takes over the parked route. It keeps the parked
	 * overlap state (speech that could cancel the first still can) and carries the words that
	 * justified it.
	 */
	#takeOverParked(
		parked: ParkedVoiceDelegation,
		event: Extract<LiveServerEvent, { type: "delegation.created" }>,
	): void {
		// Only finalized words justify a takeover, so it claims through the newest final. A partial
		// past it is judged on replay like any other: claimed only once it can no longer cancel.
		let claimThrough = parked.afterTurn ?? 0;
		for (const turn of this.#turnsWhere(turn => turn.final)) claimThrough = Math.max(claimThrough, turn.turn);
		this.#seenDelegationIds.add(parked.event.item.id);
		const { contender: _contender, ...rest } = parked;
		this.#deferredVoiceDelegation = { ...rest, event, claimThrough, takeoverTurn: this.#userLedgerTurn };
	}

	/**
	 * A delegate that arrived while the words that would justify it were still partial: their
	 * final decides. Delegable words take over the parked route; blocked or direct-address words
	 * leave it with the first delegate, and the contender is told nothing was delegated.
	 */
	#settleParkedContender(turn: UserLedgerTurn): void {
		const parked = this.#deferredVoiceDelegation;
		const contender = parked?.contender;
		if (!parked || !contender || contender.turn !== turn.turn || !turn.final) return;
		if (hasSpeechWords(turn.text) && this.#mayDelegateTurn(turn)) this.#takeOverParked(parked, contender.event);
		else this.#finishContender(parked, "nothing");
	}

	/** A held request, like a parked one, can't be superseded on the strength of a partial. */
	#waitForHeldContender(event: DelegationContender["event"]): boolean {
		const pending = this.#pendingDelegation;
		if (!pending?.speechHold || this.#delegationTiming() !== "after-speech") return false;
		if (this.#seenDelegationIds.has(event.item.id)) return true;
		const partial = this.#tailTurn();
		// A provisional [noise] can still finalize as words and cancel the hold.
		if (this.#settleClosed || !partial || partial.final || partial.claim !== undefined) return false;
		for (const turn of this.#userTurns.values()) {
			if (turn.final && turn.claim === undefined && hasSpeechWords(turn.text) && this.#mayDelegateTurn(turn))
				return false;
		}
		this.#awaitContender(pending, event, partial.turn);
		return true;
	}

	#settleHeldContender(turn: UserLedgerTurn): void {
		const pending = this.#pendingDelegation;
		const contender = pending?.contender;
		if (!pending || !contender || contender.turn !== turn.turn) return;
		if (!this.#settleClosed && hasSpeechWords(turn.text) && this.#mayDelegateTurn(turn)) {
			delete pending.contender;
			// Same hold, not a new admission through the floor; dispatch still waits for the floor.
			void this.#handleDelegation(contender.event).catch(cause => this.#reportFailure(toError(cause)));
		} else {
			this.#finishContender(pending, "nothing");
		}
	}

	#awaitContender(
		owner: { contender?: DelegationContender },
		event: DelegationContender["event"],
		turn: number,
	): void {
		// The first contender waits for those words; a later one only learns where they stand.
		if (owner.contender) {
			this.#seenDelegationIds.add(event.item.id);
			this.#sendDelegationResult(event.item.id, "pending");
		} else {
			owner.contender = { event, turn };
		}
	}

	#finishContender(owner: { contender?: DelegationContender }, outcome: "cancelled" | "nothing" | "pending"): void {
		const contender = owner.contender;
		if (!contender) return;
		delete owner.contender;
		const id = contender.event.item.id;
		this.#seenDelegationIds.add(id);
		this.#sendDelegationResult(id, outcome);
	}

	/**
	 * Show a delivery change. After a gap the voice model is told too: a delegation it made in that
	 * window may never have reached the agent.
	 */
	#handleDeliveryNotice(notice: LiveDeliveryNotice): void {
		try {
			this.#callbacks.onDeliveryNotice?.(notice);
		} catch {}
		// The reply's turn.done may have been lost with the gap: a held handoff must not wait for it.
		if (notice.kind !== "restored" && (this.#replyOpen || this.#pendingDelegation?.speechHold === "speaking")) {
			this.#replyOpen = false;
			this.#noteUtteranceEnd();
		}
		if (notice.kind !== "gap") return;
		const text = renderPromptAsset(
			"live/event-gap.md",
			eventGapTemplate,
			{},
			{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
		);
		void this.#sendBestEffort(buildSessionContextAppend(text));
	}

	/** Send in order with other sends, reporting failure instead of ending the call. */
	#sendBestEffort(message: LiveClientMessage): Promise<boolean> {
		const transport = this.#transport;
		if (!transport || this.#stopped) return Promise.resolve(false);
		const sent = this.#sendChain
			.then(() => transport.send(message))
			.then(
				() => true,
				cause => {
					logger.warn("Live best-effort send failed", { error: toError(cause).message });
					return false;
				},
			);
		this.#sendChain = sent.then(() => {});
		return sent;
	}

	/**
	 * Deliver a Codex Realtime coding handoff to the main agent session.
	 * The event contributes only its routing id. Prompt text is assembled from
	 * canonical user turns recorded by this controller. Newest intent wins:
	 * unaccepted claims move to the newest routing id, while accepted turns are
	 * retired and later speech is delivered according to the operator's delivery setting.
	 * `replayed` carries a server event released by Hold or the quiet floor after it was parked.
	 */
	async #handleDelegation(
		event: Extract<LiveServerEvent, { type: "delegation.created" }>,
		forced = false,
		replayed?: ParkedVoiceDelegation,
	): Promise<void> {
		if (this.#seenDelegationIds.has(event.item.id)) return;
		this.#seenDelegationIds.add(event.item.id);
		const latest = this.#latestUtterance;
		if (
			latest?.final &&
			this.#isDirectAddress(latest.routingText ?? latest.text) &&
			!this.#turnsWhere(turn => this.#mayDelegateTurn(turn) && turn.claim === undefined).length
		) {
			this.#rejectDirectDelegation(event.item.id, latest.text);
			return;
		}
		if (!forced && latest?.forcedDelegationId && latest.forcedDelegationId !== event.item.id) {
			if (latest.claim !== undefined || !this.#userTurns.has(latest.turn)) {
				const localId = latest.forcedDelegationId;
				// The keyword route's first server delegate owns it; a later one only learns where it stands.
				if (this.#serverDelegationIds.has(localId) || this.#delegationAliases.has(localId)) {
					this.#sendDelegationResult(event.item.id, this.#duplicateOutcome());
					return;
				}
				if (this.#serverDelegationIds.has(event.item.id)) {
					// Adopt the route only for words it still stands for; newer dictation isn't among them.
					if (this.#duplicateOutcome() === "nothing") {
						this.#sendDelegationResult(event.item.id, "nothing");
						return;
					}
					this.#delegationAliases.set(localId, event.item.id);
					latest.forcedDelegationId = event.item.id;
					if (this.#activeDelegationId === localId) this.#activeDelegationId = event.item.id;
					if (this.#pendingDelegation?.id === localId) this.#pendingDelegation.id = event.item.id;
				}
				return;
			}
			latest.forcedDelegationId = event.item.id;
		}

		// Keep a partial that may still cancel out of both a replayed request and an active takeover.
		const overlapCutoff =
			replayed &&
			this.#delegationTiming() === "after-speech" &&
			this.#delegationBargeIn() &&
			this.#serverDelegationIds.has(event.item.id)
				? (replayed.claimThrough ?? replayed.afterTurn)
				: undefined;
		const partialMayCancel =
			overlapCutoff !== undefined && replayed && (!replayed.replyEnded || this.#parkedFinalMayCancel(replayed));
		const held = this.#pendingDelegation?.speechHold !== undefined;
		const protectsHeldPartial =
			held &&
			!forced &&
			this.#delegationTiming() === "after-speech" &&
			this.#delegationBargeIn() &&
			this.#serverDelegationIds.has(event.item.id);
		const excludedPartial = (turn: UserLedgerTurn) =>
			!turn.final &&
			((protectsHeldPartial && turn.claim === undefined) ||
				(overlapCutoff !== undefined &&
					turn.turn > overlapCutoff &&
					(partialMayCancel || turn.overlapsParked === true)));
		// A claimed turn belongs to an earlier handoff; it cannot authorize superseding it.
		// While a handoff is held, only actual words can authorize taking it over; a finalized
		// `[noise]` turn stays part of the exchange.
		const newOperatorWork =
			this.#turnsWhere(
				turn =>
					this.#mayDelegateTurn(turn) &&
					turn.claim === undefined &&
					!excludedPartial(turn) &&
					(!held || hasSpeechWords(turn.text)),
			).length > 0;
		if (!newOperatorWork) {
			// A delegation carries only the operator's words; the voice model's own text is never delivered.
			this.#sendDelegationResult(event.item.id, this.#duplicateOutcome());
			return;
		}

		const generation = ++this.#delegationGeneration;
		const previousPending = this.#pendingDelegation;
		const previousGeneration = previousPending?.generation;
		const previousDelivery = this.#pendingDelivery;
		const cancelledPrevious = previousDelivery?.cancel() === true;
		if (previousDelivery && !cancelledPrevious && previousGeneration !== undefined) {
			// Acceptance won the race. Those turns already belong to the old
			// agent turn and must never be folded into this handoff. The old
			// continuation stops at the generation check, so retire their speech
			// from the composer here.
			if (previousPending?.transcriptThrough !== undefined) {
				this.#handoffTranscript.accept(previousPending.transcriptThrough);
			}
			if (previousPending?.carriesNotice) this.#noticeCarried = true;
			const accepted = this.#deleteTurns(turn => turn.claim === previousGeneration);
			this.#noteDelivered(accepted);
			this.#acceptSpeech(
				accepted
					.map(turn => turn.text)
					.join("\n\n")
					.trim(),
				previousPending?.forced ?? false,
				accepted,
			);
		}
		this.#pendingDelivery = undefined;
		if (cancelledPrevious) {
			await previousDelivery.completed.catch(() => false);
		}
		if (generation !== this.#delegationGeneration) return;
		const claimed = this.#turnsWhere(
			turn =>
				this.#mayDelegateTurn(turn) &&
				(turn.claim === undefined || turn.claim === this.#pendingDelegation?.generation) &&
				!excludedPartial(turn),
		);
		if (claimed.length === 0) {
			this.#sendDelegationResult(event.item.id, "nothing");
			return;
		}
		// The voice agent is acting on the operator's words now; hold nothing back.
		this.#releaseHeldContext();
		for (const turn of claimed) turn.claim = generation;
		const speechHold = this.#initialSpeechHold(
			event.item.id,
			forced,
			replayed,
			this.#pendingDelegation?.generation === previousGeneration ? previousPending?.speechHold : undefined,
		);
		const contender =
			speechHold && speechHold === previousPending?.speechHold ? previousPending.contender : undefined;
		if (!contender && previousPending) this.#finishContender(previousPending, "nothing");
		this.#pendingDelegation = {
			id: event.item.id,
			generation,
			forced,
			delivery: this.#delegationDelivery(),
			turns: claimed.map(turn => turn.turn),
			dispatchEnabled: false,
			dispatching: false,
			...(speechHold ? { speechHold } : {}),
			...(contender ? { contender } : {}),
		};
		this.#refreshAudioPhase();
		if (speechHold) {
			if (speechHold === previousPending?.speechHold) this.#speechHoldGeneration = generation;
			else {
				// A fresh hold never inherits a timer left by a discarded handoff.
				this.#clearSpeechHold();
				if (!replayed?.replyEnded) this.#playbackEmptySince = undefined;
				// Overlap heard while parked, or a settle window still open, counts at the end of the reply.
				if (replayed?.overlap || replayed?.settleUntil !== undefined) this.#speechHoldOverlap = true;
				if (replayed?.settleLapsed) this.#settleClosed = true;
				// Draining first must not stretch the window the operator's overlap opened while parked.
				this.#settleDeadline = replayed?.settleUntil;
				if (speechHold === "onset")
					this.#armSpeechHold(generation, SPEECH_ONSET_GRACE_MS, () => this.#finishUtterance());
				else if (speechHold === "settling")
					this.#armSpeechHold(generation, (replayed?.settleUntil ?? 0) - Date.now(), () => this.#expireSettle());
				else {
					this.#speechHoldGeneration = generation;
					// A replayed reply that already ended waits only for local playback to drain.
					if (replayed?.replyEnded || !this.#replyOpen) this.#finishUtterance();
					else this.#armSpeakingCeiling(generation);
				}
			}
			return;
		}
		// A forced or local handoff that superseded a held one leaves no hold behind.
		this.#clearSpeechHold();
		await this.#admitPendingDelegation(generation);
	}

	/** Interrupt if configured, then dispatch: the part of a handoff a speech hold postpones. */
	async #admitPendingDelegation(generation: number): Promise<void> {
		const pending = this.#pendingDelegation;
		if (!pending || pending.generation !== generation || pending.speechHold) return;
		if (
			pending.delivery === "interrupt" &&
			(this.#session.isStreaming || this.#session.isBashRunning || this.#session.isEvalRunning)
		) {
			// Coalesce concurrent live aborts: AgentSession.abort() is not
			// reentrant-safe, and every waiter only needs "some abort finished
			// after I arrived". One expected settle per real abort, not per waiter.
			if (!this.#liveAbortPromise) {
				this.#expectedAbortedSettles += 1;
				this.#liveAbortPromise = this.#session
					.abort({ reason: USER_INTERRUPT_LABEL, drainSubscribers: true })
					.finally(() => {
						this.#liveAbortPromise = undefined;
					});
			}
		}
		// A new non-interrupting handoff must not race a prior explicit interrupt's teardown.
		if (this.#liveAbortPromise) await this.#liveAbortPromise;
		if (this.#stopped) return;
		// Superseded while awaiting: the newest survivor owns the ledger claims.
		if (generation !== this.#delegationGeneration) return;
		if (this.#pendingDelegation?.generation === generation) {
			this.#pendingDelegation.dispatchEnabled = true;
		}
		await this.#dispatchPendingDelegation(generation);
	}

	/**
	 * Whether a new server handoff waits for the voice agent's utterance. Forced and local
	 * handoffs never wait. One that supersedes a held handoff takes over its place in the
	 * utterance; a replayed event keeps a settle window it opened while parked, waits for a
	 * reply still playing locally, and otherwise has nothing to wait for once the reply ended.
	 */
	#initialSpeechHold(
		id: string,
		forced: boolean,
		replayed: ParkedVoiceDelegation | undefined,
		superseded: "onset" | "speaking" | "settling" | undefined,
	): "onset" | "speaking" | "settling" | undefined {
		if (forced || this.#delegationTiming() !== "after-speech" || !this.#serverDelegationIds.has(id)) return;
		if (superseded) return superseded;
		// The parked delegate's own reply decides first: once it ended, wire output from a later reply
		// doesn't reopen it. Otherwise, between the first wire output and turn.done. Speaker levels
		// never decide this: a playback tail after turn.done is not a new utterance.
		if (!replayed?.replyEnded) return this.#replyOpen ? "speaking" : "onset";
		// Closes (and logs) a window that lapsed while parked, so it never restarts after the drain.
		const settleOpen = this.#parkedSettleOpen(replayed);
		// Playback still draining waits first; an open settle window keeps its original deadline.
		if (this.#playbackDraining()) return "speaking";
		return settleOpen ? "settling" : undefined;
	}

	/**
	 * After the reply ended, whether a parked delegate's operator final still decides it: inside
	 * an open settle window, or while the reply is still audible, unless a window already lapsed.
	 */
	#parkedFinalMayCancel(parked: ParkedVoiceDelegation): boolean {
		if (this.#parkedSettleOpen(parked)) return true;
		return !parked.settleLapsed && this.#playbackDraining();
	}

	/**
	 * Whether a parked delegate's settle window is still open. A lapsed window is closed once, with
	 * a log line: the overlapping speech produced no final transcript in time.
	 */
	#parkedSettleOpen(parked: { settleUntil?: number; overlap?: boolean; settleLapsed?: boolean }): boolean {
		if (parked.settleUntil === undefined) return false;
		if (parked.settleUntil > Date.now()) return true;
		delete parked.settleUntil;
		delete parked.overlap;
		parked.settleLapsed = true;
		logger.info("Live parked handoff kept: overlapping speech produced no final transcript in time", {
			settleMs: SPEECH_SETTLE_MS,
		});
		return false;
	}

	#armSpeechHold(generation: number, ms: number, expire: () => void = () => this.#releaseSpeechHold()): void {
		clearTimeout(this.#speechHoldTimer);
		this.#speechHoldGeneration = generation;
		this.#speechHoldTimer = setTimeout(() => {
			this.#speechHoldTimer = undefined;
			this.#guardEvent(() => {
				if (this.#pendingDelegation?.generation === this.#speechHoldGeneration) expire();
			});
		}, ms);
	}

	#clearSpeechHold(): void {
		clearTimeout(this.#speechHoldTimer);
		this.#speechHoldTimer = undefined;
		this.#speechHoldOverlap = false;
		this.#settleClosed = false;
		this.#holdReplyEnded = false;
		this.#settleDeadline = undefined;
	}

	/**
	 * A lost turn.done must not keep a handoff waiting for an unrelated later reply: a reply with no
	 * wire output for {@link SPEECH_HOLD_IDLE_MS} counts as ended. Every delta restarts the wait, so
	 * a long reply is never cut off.
	 */
	#armSpeakingCeiling(generation: number): void {
		this.#armSpeechHold(generation, SPEECH_HOLD_IDLE_MS, () => {
			logger.info("Live held handoff: the voice agent's reply went quiet without turn.done; treating it as ended", {
				idleMs: SPEECH_HOLD_IDLE_MS,
			});
			this.#replyOpen = false;
			this.#finishUtterance();
		});
	}

	/**
	 * Wire output from the voice agent: a held handoff now waits for the end of that utterance.
	 * A hold whose reply already ended (turn.done, gap, idle or grace) stays ended: late or
	 * duplicate audio neither reopens it nor replaces its drain poll.
	 */
	#noteSpeechOnset(): void {
		if (!this.#replyOpen && !this.#holdReplyEnded && !this.#deferredVoiceDelegation?.replyEnded)
			this.#playbackEmptySince = undefined;
		this.#replyOpen = true;
		const pending = this.#pendingDelegation;
		if (!pending?.speechHold || pending.speechHold === "settling" || this.#holdReplyEnded) return;
		pending.speechHold = "speaking";
		this.#armSpeakingCeiling(pending.generation);
	}

	/** Overlapping operator speech: an open partial, or local microphone input over the reply. */
	#operatorOverlapping(overlap: boolean): boolean {
		const tail = this.#tailTurn();
		return this.#delegationBargeIn() && (overlap || (tail !== undefined && !tail.final && tail.claim === undefined));
	}

	/** The voice agent's turn.done. A parked handoff opens a settle window for overlapping speech. */
	#noteUtteranceEnd(): void {
		const parked = this.#deferredVoiceDelegation;
		if (parked && !parked.replyEnded) {
			// turn.done may be this reply's first admitted event. The previous reply's empty
			// samples don't count, but subsequent polls and replay share this observation.
			this.#playbackEmptySince = undefined;
			parked.replyEnded = true;
			if (this.#operatorOverlapping(parked.overlap === true)) parked.settleUntil = Date.now() + SPEECH_SETTLE_MS;
			if (this.#delegationTiming() === "after-speech" && !this.#parkedDrainTimer) this.#pollParkedDrain();
		}
		this.#finishUtterance();
	}

	/**
	 * The reply ended (turn.done, or an onset grace with no wire output): wait until local playback
	 * has drained, then release, or settle briefly when the operator may be talking over it.
	 */
	#finishUtterance(): void {
		const pending = this.#pendingDelegation;
		if (!pending?.speechHold || pending.speechHold === "settling") return;
		// Per hold: late or duplicate wire audio can't make this reply's partials decide again.
		this.#holdReplyEnded = true;
		if (this.#awaitingDrain(() => this.#finishUtterance())) return;
		if (!this.#settleClosed && this.#operatorOverlapping(this.#speechHoldOverlap)) {
			const deadline = this.#settleDeadline;
			const ms = deadline === undefined ? SPEECH_SETTLE_MS : deadline - Date.now();
			if (ms <= 0) {
				this.#expireSettle();
				return;
			}
			pending.speechHold = "settling";
			this.#armSpeechHold(pending.generation, ms, () => this.#expireSettle());
			return;
		}
		this.#releaseSpeechHold();
	}

	/** Native playback is drained only after 250 ms of continuously observed empty samples. */
	#playbackDraining(): boolean {
		const playback = this.#transport?.playbackQueueStats?.();
		if (!playback) return false;
		if (playback.queuedMs > 0) {
			this.#playbackEmptySince = undefined;
			return true;
		}
		const now = Date.now();
		this.#playbackEmptySince ??= now;
		return now - this.#playbackEmptySince < OUTPUT_SILENCE_MS;
	}

	/** Sample the same drain clock even before the floor opens and an active hold can poll it. */
	#pollParkedDrain(): void {
		this.#parkedDrainTimer = undefined;
		if (!this.#deferredVoiceDelegation?.replyEnded || !this.#playbackDraining()) return;
		this.#parkedDrainTimer = setTimeout(
			() => this.#guardEvent(() => this.#pollParkedDrain()),
			PLAYBACK_DRAIN_POLL_MS,
		);
	}

	#awaitingDrain(retry: () => void): boolean {
		const pending = this.#pendingDelegation;
		if (!pending || !this.#playbackDraining()) return false;
		this.#armSpeechHold(pending.generation, PLAYBACK_DRAIN_POLL_MS, retry);
		return true;
	}

	#expireSettle(): void {
		logger.info("Live held handoff released: overlapping speech produced no final transcript in time", {
			delegationId: this.#pendingDelegation?.id,
			settleMs: SPEECH_SETTLE_MS,
		});
		this.#releaseSettled();
	}

	/** The settle decided to release; playback still has to drain first. */
	#releaseSettled(): void {
		this.#settleClosed = true;
		if (this.#pendingDelegation) this.#finishContender(this.#pendingDelegation, "nothing");
		if (this.#awaitingDrain(() => this.#releaseSettled())) return;
		this.#releaseSpeechHold();
	}

	#releaseSpeechHold(): void {
		const pending = this.#pendingDelegation;
		this.#clearSpeechHold();
		if (!pending?.speechHold) return;
		this.#finishContender(pending, "nothing");
		delete pending.speechHold;
		this.#refreshAudioPhase();
		void this.#admitPendingDelegation(pending.generation).catch(cause => this.#reportFailure(toError(cause)));
	}

	/**
	 * New operator words while a handoff is held. With barge-in on, actual words cancel it: the
	 * claims are released (the words stay in the composer) and the voice model learns that nothing
	 * was delegated. While settling, only the final transcript decides: words cancel, anything
	 * else releases.
	 */
	#noteHeldSpeech(text: string, final: boolean, turn?: number): void {
		const pending = this.#pendingDelegation;
		// A decided overlap stays decided while playback drains.
		if (!pending?.speechHold || this.#settleClosed) return;
		// The settle window a parked delegate carried closes on time, even while playback still drains.
		if (this.#settleDeadline !== undefined && Date.now() >= this.#settleDeadline) {
			this.#settleClosed = true;
			return;
		}
		// Once the reply ended (settling, or draining its playback), only a final transcript decides.
		const replyEnded = pending.speechHold === "settling" || this.#holdReplyEnded;
		if (!final && replyEnded) return;
		const words = hasSpeechWords(text);
		if (this.#delegationBargeIn() && words) {
			this.#clearSpeechHold();
			this.#delegationGeneration += 1;
			this.#pendingDelegation = undefined;
			const released: number[] = [];
			for (const turn of this.#userTurns.values()) {
				if (turn.claim !== pending.generation) continue;
				turn.claim = undefined;
				released.push(turn.turn);
			}
			this.#forgetAnsweredTurns(released);
			this.#sendDelegationResult(pending.id, "cancelled");
			this.#finishContender(pending, "cancelled");
			this.#refreshAudioPhase();
			return;
		}
		if (!final) return;
		if (!words && pending.contender?.turn === turn) this.#finishContender(pending, "nothing");
		// The overlapping speech resolved without words; draining playback must not settle it again.
		this.#speechHoldOverlap = false;
		if (pending.speechHold === "settling") this.#releaseSettled();
	}

	/**
	 * A cancelled handoff's words stay in the composer: the voice agent's reply must not retire them
	 * at its turn.done as speech it answered. Other turns it answered still retire.
	 */
	#forgetAnsweredTurns(turns: readonly number[]): void {
		if (this.#answeredTurns) this.#answeredTurns = this.#answeredTurns.filter(turn => !turns.includes(turn));
		if (this.#releasedReplyTurns)
			this.#releasedReplyTurns = this.#releasedReplyTurns.filter(turn => !turns.includes(turn));
	}

	/**
	 * Barge-in on a server delegation still parked by Hold or the quiet floor: words in a turn begun
	 * after it was parked and before the voice agent's reply ended cancel it as they would a held one.
	 * After the reply ended, only a final inside the settle window counts, including a turn first
	 * recognized after the reply ended.
	 */
	#noteParkedSpeech(turn: UserLedgerTurn): void {
		if (this.#parkedSpeechCancels(turn)) return;
		// The words that justified a takeover belong to it once final, so it delivers them.
		const parked = this.#deferredVoiceDelegation;
		if (
			parked &&
			turn.final &&
			parked.takeoverTurn !== undefined &&
			turn.turn <= parked.takeoverTurn &&
			turn.turn > (parked.claimThrough ?? 0) &&
			this.#userTurns.get(turn.turn) === turn
		)
			parked.claimThrough = turn.turn;
	}

	/** Whether `turn` cancels the parked server delegate (and cancel it if so). */
	#parkedSpeechCancels(turn: UserLedgerTurn): boolean {
		const parked = this.#deferredVoiceDelegation;
		if (
			!parked ||
			parked.directAnswerTurn !== undefined ||
			turn.turn <= (parked.afterTurn ?? 0) ||
			this.#delegationTiming() !== "after-speech" ||
			!this.#delegationBargeIn() ||
			!this.#serverDelegationIds.has(parked.event.item.id) ||
			(parked.replyEnded && !(turn.final && this.#parkedFinalMayCancel(parked)))
		)
			return false;
		if (!hasSpeechWords(turn.text)) {
			if (turn.final) {
				delete parked.settleUntil;
				delete parked.overlap;
			}
			return false;
		}
		this.#deferredVoiceDelegation = undefined;
		this.#seenDelegationIds.add(parked.event.item.id);
		const afterTurn = parked.afterTurn ?? 0;
		this.#forgetAnsweredTurns(
			this.#turnsWhere(
				candidate =>
					candidate.turn <= afterTurn && candidate.claim === undefined && this.#mayDelegateTurn(candidate),
			).map(candidate => candidate.turn),
		);
		this.#sendDelegationResult(parked.event.item.id, "cancelled");
		this.#finishContender(parked, "cancelled");
		return true;
	}

	/**
	 * Tell the voice model that its delegation `id` delivered nothing new: cancelled by the operator,
	 * the same words already delivered or accepted, the same words held or parked for delivery
	 * (`pending`), or no new words at all.
	 */
	#sendDelegationResult(id: string, outcome: "cancelled" | "nothing" | "already" | "pending"): void {
		if (!this.#serverDelegationIds.has(this.#delegationAliases.get(id) ?? id)) return;
		const text = this.#renderLiveNotice("live/delegation-result.md", delegationResultTemplate, {
			cancelled: outcome === "cancelled",
			already: outcome === "already",
			pending: outcome === "pending",
		});
		void this.#queueSend(this.#voiceContext(id, text));
	}

	/**
	 * A delegate without new words, judged by the operator's newest utterance, finalized dictation
	 * included. `pending` when the held handoff claims it, or the parked one (`parkedThrough`) will
	 * carry it; `already` when a delivered handoff carried words at or after it; otherwise `nothing`,
	 * including newer words no handoff may carry (blocked, addressed to the voice agent, or dictated).
	 */
	#duplicateOutcome(parkedThrough?: number): "already" | "pending" | "nothing" {
		let latest: UserLedgerTurn | undefined;
		for (const turn of this.#turnsWhere(turn => hasSpeechWords(turn.text)))
			if (!latest || turn.turn > latest.turn) latest = turn;
		// Words that already left the ledger after it (delivered or answered) are the newer ones.
		if (latest && latest.turn < this.#retiredWordsTurn) latest = undefined;
		// Dictation never rides a handoff: once it is the newest utterance, nothing carries it.
		if (this.#dictatedAt > Math.max(latest?.turn ?? 0, this.#retiredWordsTurn)) return "nothing";
		if (latest && this.#mayDelegateTurn(latest)) {
			const pending = this.#pendingDelegation;
			if (pending && latest.claim === pending.generation) return "pending";
			if (parkedThrough !== undefined && latest.claim === undefined && latest.turn <= parkedThrough)
				return "pending";
		}
		if (latest) return "nothing";
		return this.#deliveredThroughTurn > 0 && this.#deliveredThroughTurn >= this.#retiredWordsTurn
			? "already"
			: "nothing";
	}

	/** A handoff carrying these turns was accepted by the main agent, directly or into its queue. */
	#noteDelivered(turns: readonly UserLedgerTurn[]): void {
		for (const turn of turns) this.#deliveredThroughTurn = Math.max(this.#deliveredThroughTurn, turn.turn);
	}

	/** Render this call's live-mode notice; it rides ahead of handoffs until its queued copy reaches context. */
	#prepareLiveModeNotice(): void {
		if (!this.#liveModeNotice()) return;
		const text = this.#renderLiveNotice("live/backend-notice.md", backendNoticeTemplate, {}).trim();
		this.#notice = { id: crypto.randomUUID(), text };
	}

	/**
	 * Render one of live mode's optional prompt assets. An override that can't be read or rendered
	 * falls back to the bundled text with a warning: it never aborts a call.
	 */
	#renderLiveNotice(id: string, bundled: string, context: Record<string, unknown>): string {
		try {
			return renderPromptAsset(id, bundled, context, {
				cwd: this.#session.sessionManager.getCwd(),
				kind: "notice",
			});
		} catch (cause) {
			logger.warn("Live prompt override unusable; using the bundled text", { id, error: toError(cause).message });
			return prompt.render(bundled, context);
		}
	}

	/** Once the call is up, queue the notice for the main agent's next turn; it never starts or interrupts one. */
	#stageLiveModeNotice(): void {
		const notice = this.#notice;
		if (!notice) return;
		const delivery = this.#session.sendCustomMessageWithReceipt(
			{
				customType: LIVE_MODE_NOTICE_TYPE,
				content: notice.text,
				display: true,
				attribution: "agent",
				details: { id: notice.id },
			},
			{ deliverAs: "nextTurn", triggerTurn: false },
		);
		this.#noticeDelivery = delivery;
		void delivery.accepted.catch(cause => {
			if (!this.#stopped) logger.warn("Live mode notice failed", { error: String(cause) });
		});
		void delivery.completed.catch(() => {});
	}

	/**
	 * The notice text to carry ahead of a handoff while this call's queued notice has not reached
	 * the agent's context. The queued copy stays authoritative; repeating it is preferable to a
	 * handoff the agent reads without knowing a voice call is under way.
	 */
	#noticePrefix(): string {
		const notice = this.#notice;
		if (!notice) return "";
		const delivered = this.#session.messages.some(
			message =>
				message.role === "custom" &&
				message.customType === LIVE_MODE_NOTICE_TYPE &&
				(message.details as { id?: string } | undefined)?.id === notice.id,
		);
		return delivered ? "" : `${notice.text}\n\n`;
	}

	/**
	 * The call ended: cancel a notice not yet accepted and withdraw one still queued or reserved by
	 * a prompt being prepared. True when the agent has seen it (in context, carried ahead of an
	 * accepted handoff, or taken where it can no longer be withdrawn), so the end must be announced.
	 */
	#withdrawLiveModeNotice(): boolean {
		const notice = this.#notice;
		if (!notice) return false;
		const ours = (message: { role?: string; customType?: string; details?: unknown }) =>
			message.customType === LIVE_MODE_NOTICE_TYPE &&
			(message.details as { id?: string } | undefined)?.id === notice.id;
		const staged = this.#noticeDelivery;
		this.#noticeDelivery = undefined;
		const cancelled = staged?.cancel() === true;
		if (this.#session.messages.some(message => message.role === "custom" && ours(message))) return true;
		const withdrawn = this.#session.withdrawNextTurnMessages(ours);
		return this.#noticeCarried || (staged !== undefined && !cancelled && !withdrawn);
	}

	/** Best-effort, after teardown: tell an agent that saw the start notice that the call ended. */
	#announceLiveModeEnded(): void {
		const notice = this.#notice;
		this.#notice = undefined;
		if (!notice) return;
		try {
			const text = this.#renderLiveNotice("live/backend-notice-ended.md", backendNoticeEndedTemplate, {}).trim();
			const delivery = this.#session.sendCustomMessageWithReceipt(
				{
					customType: LIVE_MODE_ENDED_TYPE,
					content: text,
					display: true,
					attribution: "agent",
					details: { id: notice.id },
				},
				{ deliverAs: "nextTurn", triggerTurn: false },
			);
			void delivery.accepted.catch(cause => logger.warn("Live mode end notice failed", { error: String(cause) }));
			void delivery.completed.catch(() => {});
		} catch (cause) {
			logger.warn("Live mode end notice failed", { error: toError(cause).message });
		}
	}

	#flushHandoffTranscript(tail: boolean): Promise<void> | undefined {
		const transcript = this.#handoffTranscript;
		// A handoff parked by Hold or the quiet floor keeps the exchange it will carry once released.
		const parked = this.#deferredVoiceDelegation !== undefined && this.#delegationTiming() === "after-speech";
		if (this.#transcriptFlush || (!tail && (this.#stopped || this.#pendingDelegation || parked))) return;
		const entries = tail ? transcript.tail() : transcript.completed();
		if (!entries.length) return;
		const delivery = this.#session.sendCustomMessageWithReceipt(
			{
				customType: "live-transcript-context",
				content: transcript.formatContext(entries, tail),
				display: false,
				attribution: "agent",
			},
			{ deliverAs: "nextTurn", triggerTurn: false },
		);
		void delivery.completed.catch(() => {});
		const flush = delivery.accepted
			.then(() => transcript.flushed(entries))
			.catch(cause => logger.warn("Live transcript context delivery failed", { error: String(cause) }))
			.finally(() => {
				this.#transcriptFlush = undefined;
			});
		this.#transcriptFlush = flush;
		return flush;
	}

	async #dispatchPendingDelegation(generation: number): Promise<void> {
		if (this.#transcriptFlush) await this.#transcriptFlush;
		const pending = this.#pendingDelegation;
		if (!pending || pending.generation !== generation || !pending.dispatchEnabled || pending.dispatching) {
			return;
		}
		if (this.#voiceTurnBlocked()) return;
		const turns = pending.turns
			.map(turnNumber => this.#userTurns.get(turnNumber))
			.filter((turn): turn is UserLedgerTurn => turn !== undefined && turn.claim === generation);
		if (turns.length === 0 || turns.some(turn => !turn.final)) return;
		const merged = turns
			.map(turn => turn.text)
			.join("\n\n")
			.trim();
		if (!merged) return;
		pending.dispatching = true;
		const transcript = this.#handoffTranscript.snapshot(merged);
		pending.transcriptThrough = transcript.through;
		const envelope = renderDelegationEnvelope(
			resolveDelegationEnvelopeTemplate(this.#delegationEnvelope(), this.#session.sessionManager.getCwd()),
			transcript.values,
		);
		const noticePrefix = this.#noticePrefix();
		pending.carriesNotice = noticePrefix !== "";
		const handoffContent = `${noticePrefix}${envelope}`;
		const details: LiveDelegationDetails = { operator: merged };
		if (pending.delivery !== "interrupt") details.delegationId = pending.id;
		const delivery = this.#session.sendCustomMessageWithReceipt(
			{
				customType: LIVE_DELEGATION_MESSAGE_TYPE,
				content: handoffContent,
				display: true,
				attribution: "agent",
				details,
			},
			{
				triggerTurn: true,
				...(pending.delivery === "followUp" ? { deliverAs: "followUp" as const } : {}),
				steeringInterruptMode: "wait",
			},
		);
		this.#pendingDelivery = delivery;
		void delivery.completed.catch(() => {});
		let accepted = false;
		try {
			await delivery.accepted;
			this.#handoffTranscript.accept(transcript.through);
			if (noticePrefix) this.#noticeCarried = true;
			accepted = true;
			if (generation !== this.#delegationGeneration) return;
			this.#noteDelivered(this.#deleteTurns(turn => turn.claim === generation));
			this.#pendingDelegation = undefined;
			this.#pendingDelivery = undefined;
			if (pending.delivery === "interrupt") {
				this.#activeDelegationId = this.#delegationAliases.get(pending.id) ?? pending.id;
				this.#completedResponse = undefined;
				this.#answeredAtPause = false;
				this.#coConsumedDelegationIds.length = 0;
				this.#awaitingDelegatedResponse = false;
				this.#lastRelayedResponse = undefined;
				this.#thinkingRelayedLength = 0;
			}
			this.#acceptSpeech(merged, pending.forced, turns);
			await delivery.completed;
		} catch (cause) {
			// A newer handoff supersedes this continuation; its delivery owns any error.
			if (generation !== this.#delegationGeneration) return;
			if (!accepted) {
				// Normalization/preflight/drop failures occur before ownership.
				// Release the claim but retain the canonical transcript so a
				// later, distinct delegation trigger can retry it.
				for (const turn of this.#userTurns.values()) {
					if (turn.claim === generation) turn.claim = undefined;
				}
				this.#pendingDelegation = undefined;
				this.#pendingDelivery = undefined;
				this.#refreshAudioPhase();
				return;
			}
			throw cause;
		}
	}

	#acceptSpeech(
		text: string,
		forced: boolean,
		turns: readonly UserLedgerTurn[],
		scope: "composer" | "turns" = "composer",
	): void {
		if (!text) return;
		const ids: number[] = [];
		let receipts: number[] | undefined;
		for (const turn of turns) {
			if (turn.composerReceipt) {
				ids.push(...turn.composerReceipt.turns);
				(receipts ??= []).push(turn.composerReceipt.id);
			} else {
				ids.push(turn.turn);
			}
		}
		this.#callbacks.onSpeechSent?.(
			text,
			scope === "turns" || this.#userTurns.size > 0 || receipts ? ids : undefined,
			receipts,
		);
		if (forced) void this.sendOperatorText(text, "both");
		this.#scheduleTranscriptKeyword();
	}

	#canUseProvider(provider: LiveProvider): boolean {
		return !cfgOffline.get(this.#session.settings) || this.#session.model?.provider === provider;
	}

	/** Offline mode reaches only the session's provider, unless `live.endpoint` names the voice server. */
	#assertProviderAllowed(): void {
		if (this.#endpoint) return;
		const provider = this.#transport?.provider;
		const allowed = provider
			? this.#canUseProvider(provider)
			: this.#canUseProvider("openai-codex") || this.#canUseProvider(NEOPROXY_PROVIDER_ID);
		if (allowed) return;
		throw new Error(
			provider
				? `Live audio cannot use ${provider} outside the active session provider in offline mode.`
				: "Live audio requires an openai-codex or neoproxy session provider, or live.endpoint, in offline mode.",
		);
	}

	#handleSessionEvent(event: AgentSessionEvent): void {
		if (event.type === "model_changed") this.#assertProviderAllowed();
		if (event.type === "message_start" && event.message.role === "assistant") {
			// A provider continuation still belongs to the current handoff, not its prior stop.
			this.#completedResponse = undefined;
			this.#awaitingDelegatedResponse = false;
		}
		if (
			event.type === "message_start" &&
			event.message.role === "user" &&
			!event.message.synthetic &&
			event.message.attribution !== "agent"
		) {
			// The session consumed an operator message: tell the voice agent once, at the point it is
			// real (never on queue admission or for a prompt that was rejected before running).
			const content = event.message.content;
			const text = (
				typeof content === "string"
					? content
					: content
							.filter(part => part.type === "text")
							.map(part => part.text)
							.join("\n")
			).trim();
			this.#settlePriorRoute();
			if (text) void this.sendOperatorText(text, "both");
			const entryId = getMessageEntryId(event.message);
			const audible = entryId !== undefined && this.#audibleOperatorEntries.delete(entryId);
			if (!this.#activeDelegationId) {
				// Messages consumed into one answer share its route: any `both` among them makes it
				// spoken. Settlement (closeDelegation) clears both flags for the next answer.
				this.#operatorTurnPending ||= audible;
				this.#silentOperatorTurn = !this.#operatorTurnPending;
			}
		}
		if (
			event.type === "message_start" &&
			event.message.role === "custom" &&
			event.message.customType === LIVE_DELEGATION_MESSAGE_TYPE
		) {
			const details = event.message.details as LiveDelegationDetails | undefined;
			if (details?.delegationId) {
				// Queue membership cannot predict whether steering or follow-up runs next.
				// Retire the preceding answer only when this handoff actually takes over.
				this.#settlePriorRoute();
				if (this.#awaitingDelegatedResponse && this.#activeDelegationId) {
					if (!this.#coConsumedDelegationIds.includes(this.#activeDelegationId)) {
						this.#coConsumedDelegationIds.push(this.#activeDelegationId);
					}
				} else {
					this.#coConsumedDelegationIds.length = 0;
				}
				this.#awaitingDelegatedResponse = true;
				this.#activeDelegationId = this.#delegationAliases.get(details.delegationId) ?? details.delegationId;
				this.#lastRelayedResponse = undefined;
				this.#thinkingRelayedLength = 0;
			}
			return;
		}
		if (event.type === "irc_message") {
			this.#relayCrewMessage(event.message);
			return;
		}
		if (event.type === "message_update" && event.message.role === "assistant") {
			this.#relayThinkingProgress(event.message);
			return;
		}
		if (event.type === "message_end" && event.message.role === "assistant") {
			this.#thinkingRelayedLength = 0;
			if (event.message.stopReason === "toolUse") this.#appendProgress(event.message);
			return;
		}
		if (event.type === "turn_end" && event.message.role === "assistant") {
			this.#completedResponse = event.message.stopReason === "stop" ? event.message : undefined;
			return;
		}
		if (event.type !== "agent_end" && event.type !== "agent_pause") return;
		// Expected obsolete settle from a live-handoff abort: agent-core emits a
		// fresh empty assistant message with stopReason "aborted" for a deliberate
		// abort. Consume the token and ignore the settle entirely — relaying would
		// be empty and closing would retire the delegation the NEW turn owns. All
		// other terminal settles (including genuinely empty completions) keep
		// closing unconditionally so a stale delegation id can never route later
		// unrelated output into the voice call.
		if (this.#expectedAbortedSettles > 0) {
			const settled = [...event.messages].reverse().find(message => message?.role === "assistant");
			if (settled?.role === "assistant" && settled.stopReason === "aborted") {
				this.#expectedAbortedSettles -= 1;
				return;
			}
		}
		const { relay, closeDelegation } = classifyRelaySettle(
			event.type === "agent_pause" ? { isTerminal: false, hasFinalResponse: event.hasFinalResponse } : {},
		);
		if (!relay) return;
		this.#appendFinalResponse(event.messages, { closeDelegation });
		this.#answeredAtPause = !closeDelegation;
		this.#completedResponse = undefined;
	}

	/**
	 * New input (operator message or handoff) is taking over the run. A queued answer of the previous
	 * route settles under that route first (no agent_end separates them); a route whose answer was
	 * already delivered at a pause, spoken or gated, ends without replay.
	 */
	#settlePriorRoute(): void {
		if (this.#completedResponse) {
			this.#appendFinalResponse([this.#completedResponse], { closeDelegation: true });
			this.#completedResponse = undefined;
		} else if (this.#answeredAtPause) {
			this.#appendFinalResponse([], { closeDelegation: true });
		}
		this.#answeredAtPause = false;
	}

	#appendProgress(message: AssistantMessage): void {
		const delegationId = this.#activeDelegationId;
		if (!delegationId) return;
		if (!this.#relayGates().progress) return;
		const progress = this.#extractAssistantText(message).trim();
		if (!progress) return;
		const chunks = chunkLiveContext(progress);
		this.#deliverOrHold("progress", () => {
			if (!this.#relayGates().progress) return;
			for (const chunk of chunks) {
				this.#queueSend(this.#voiceContext(delegationId, chunk, "commentary"));
			}
		});
	}

	/**
	 * The voice agent began a response. Only a response to the operator's speech answers it;
	 * narration of released context (reports, final answers) must not retire turns awaiting a
	 * handoff. Classified once per response, before output releases any held context.
	 */
	#noteResponseStart(): void {
		if (this.#responding) return;
		this.#responding = true;
		// The response consumes the context sent before it; context sent during it counts for the next.
		const fromContext = this.#contextSinceResponse;
		this.#contextSinceResponse = false;
		const released = this.#releasedReplyTurns;
		this.#releasedReplyTurns = undefined;
		if (this.#answeredTurns || fromContext) return;
		// Only speech addressed to Iris is hers to answer; a backchannel or reply to anything
		// else must not swallow the operator's pending words before the next handoff.
		this.#answeredTurns =
			released ??
			this.#turnsWhere(
				turn =>
					turn.final &&
					!turn.blocked &&
					turn.claim === undefined &&
					this.#isDirectAddress(turn.routingText ?? turn.text),
			).map(turn => turn.turn);
	}

	/** The operator sent the message reserved as `entryId` with the destination `both`: once the
	 *  session consumes it, its final answer goes to the voice agent like a delegated one. */
	expectOperatorTurn(entryId: string): void {
		if (!this.#stopped) this.#audibleOperatorEntries.add(entryId);
	}

	#appendFinalResponse(messages: readonly AgentMessage[], options: { closeDelegation: boolean }): void {
		const delegationId = this.#activeDelegationId;
		if (!delegationId) {
			if (this.#operatorTurnPending) this.#relayOperatorTurnResult(messages, options);
			else if (this.#silentOperatorTurn) this.#mirrorOperatorTurnResult(messages, options);
			return;
		}
		// A shared operator prompt folded into the delegated turn is answered by this settle.
		if (options.closeDelegation) this.#operatorTurnPending = false;
		if (this.#relayGates().finalAnswers) {
			for (let index = messages.length - 1; index >= 0; index -= 1) {
				const message = messages[index];
				if (message?.role !== "assistant") continue;
				// Already relayed at an earlier pause: a wake that produced no new answer
				// must not make the relay repeat itself.
				if (message === this.#lastRelayedResponse) break;
				const text = this.#extractAssistantText(message).trim();
				if (!text) continue;
				this.#lastRelayedResponse = message;
				const finalContext = this.#renderFinalMessage(text);
				// The operator asked for this answer: deliver it now. The speakable hold is for
				// unsolicited context only; holding a final answer delays it until the next handoff.
				this.#contextSinceResponse = true;
				this.refreshTurnGate(false);
				for (const chunk of chunkLiveContext(finalContext)) {
					for (const coConsumedId of this.#coConsumedDelegationIds) {
						this.#queueSend(this.#voiceContext(coConsumedId, chunk));
					}
					this.#queueSend(this.#voiceContext(delegationId, chunk));
				}
				break;
			}
		}
		if (options.closeDelegation) {
			// A final answer supersedes progress held during operator activity.
			// Retire it now, before narration or the quiet deadline can release it.
			this.#heldContext = this.#heldContext.filter(item => item.kind !== "progress");
			this.#activeDelegationId = undefined;
			this.#coConsumedDelegationIds.length = 0;
			this.#awaitingDelegatedResponse = false;
			this.#lastRelayedResponse = undefined;
			this.#silentOperatorTurn = false;
		}
		this.#refreshAudioPhase();
	}

	#renderFinalMessage(message: string): string {
		const codex = this.#codexInstructions !== undefined;
		return renderPromptAsset(
			codex ? "live/codex-final-message.md" : "live/agent-final-message.md",
			codex ? codexFinalMessageTemplate : agentFinalMessageTemplate,
			{ message },
			{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
		);
	}

	/** Relay the final answer of an operator-started turn at session level, labeled per chunk. */
	#relayOperatorTurnResult(messages: readonly AgentMessage[], options: { closeDelegation: boolean }): void {
		if (this.#relayGates().finalAnswers) {
			const message = messages.findLast(candidate => candidate?.role === "assistant");
			const text =
				message && message !== this.#lastRelayedResponse ? this.#extractAssistantText(message).trim() : "";
			if (text && message) {
				this.#lastRelayedResponse = message;
				const labelBytes = Buffer.byteLength(this.#renderFinalMessage(""), "utf8");
				this.#contextSinceResponse = true;
				this.refreshTurnGate(false);
				for (const part of chunkLiveContext(text, CONTEXT_CHUNK_BYTES - labelBytes)) {
					this.#queueSend(buildSessionContextAppend(this.#renderFinalMessage(part)));
				}
			}
		}
		if (options.closeDelegation) {
			this.#operatorTurnPending = false;
			this.#silentOperatorTurn = false;
			this.#lastRelayedResponse = undefined;
		}
	}

	/** The answer to an operator turn the voice agent did not delegate: silent context, never spoken. */
	#mirrorOperatorTurnResult(messages: readonly AgentMessage[], options: { closeDelegation: boolean }): void {
		const message = messages.findLast(candidate => candidate?.role === "assistant");
		const text = message && message !== this.#lastRelayedResponse ? this.#extractAssistantText(message).trim() : "";
		if (text && message) {
			this.#lastRelayedResponse = message;
			const render = (part: string) =>
				renderPromptAsset(
					"live/operator-turn-answer.md",
					operatorTurnAnswerTemplate,
					{ message: part },
					{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
				);
			const labelBytes = Buffer.byteLength(render(""), "utf8");
			for (const part of chunkLiveContext(text, CONTEXT_CHUNK_BYTES - labelBytes)) {
				this.#queueSend(buildSessionContextAppend(render(part), "commentary"));
			}
		}
		if (options.closeDelegation) {
			this.#silentOperatorTurn = false;
			this.#lastRelayedResponse = undefined;
		}
	}

	/**
	 * Hand composer text the operator typed to the voice model. `voice` addresses it to the
	 * voice agent, which answers it and must not delegate it; `both` marks text already sent
	 * to the main agent as silent awareness. Sent immediately: the operator is the source,
	 * so the speakable hold does not apply. Resolves whether every chunk reached the
	 * transport; text still waiting for the connection resolves false if the call ends first.
	 */
	sendOperatorText(text: string, audience: "voice" | "both"): Promise<boolean> {
		const message = text.trim();
		if (!message || this.#stopped) return Promise.resolve(false);
		const templateId = audience === "voice" ? "live/operator-typed-message.md" : "live/operator-shared-message.md";
		const template = audience === "voice" ? operatorTypedMessageTemplate : operatorSharedMessageTemplate;
		// A typed prompt makes the voice agent answer it, not the speech around it.
		if (audience === "voice") {
			this.#contextSinceResponse = true;
			this.refreshTurnGate(false);
		}
		const channel = audience === "voice" ? undefined : "commentary";
		// Every chunk carries the routing label: the voice agent routes each context item by it.
		const labelBytes = Buffer.byteLength(
			renderPromptAsset(
				templateId,
				template,
				{ message: "" },
				{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
			),
			"utf8",
		);
		const deliveries: Promise<boolean>[] = [];
		for (const part of chunkLiveContext(message, CONTEXT_CHUNK_BYTES - labelBytes)) {
			const context = buildSessionContextAppend(
				renderPromptAsset(
					templateId,
					template,
					{ message: part },
					{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
				),
				channel,
			);
			if (this.#connected) {
				deliveries.push(this.#queueSend(context));
			} else {
				const { promise, resolve } = Promise.withResolvers<boolean>();
				this.#pendingOperatorText.push({ message: context, sent: resolve });
				deliveries.push(promise);
			}
		}
		return Promise.all(deliveries).then(results => results.every(Boolean));
	}

	/**
	 * The operator submitted the composer, which already holds every spoken utterance not yet
	 * handed off. Drop the unclaimed ledger turns and cancel a handoff that has claimed turns but
	 * is not yet accepted, so neither a later delegation nor the pending one relays words the
	 * operator already sent, edited, or deleted. Turns the main agent already accepted stay
	 * with it. Returns false when a handoff was accepted but has not yet retired its speech from
	 * the composer: submitting now would send those words a second time.
	 */
	retireComposerSpeech(preserveTurns?: readonly number[]): boolean {
		const pending = this.#pendingDelegation;
		const last = this.#tailTurn();
		if (pending && !(this.#pendingDelivery?.cancel() ?? true)) return false;
		if (pending) {
			// Supersede the handoff: its in-flight abort/dispatch sees a newer generation and stops.
			this.#delegationGeneration += 1;
			this.#pendingDelegation = undefined;
			this.#pendingDelivery = undefined;
			this.#clearSpeechHold();
			this.#deleteTurns(turn => turn.claim === pending.generation && !preserveTurns?.includes(turn.turn));
			for (const turn of this.#userTurns.values()) {
				if (turn.claim === pending.generation) turn.claim = undefined;
			}
			this.#refreshAudioPhase();
		}
		this.#deleteTurns(turn => turn.claim === undefined && !preserveTurns?.includes(turn.turn));
		// A partial turn retired mid-utterance: the rest of it, final included, is already handled.
		if (last && !last.final && !this.#userTurns.has(last.turn)) this.#retiredPartialTurn = last.turn;
		this.#answeredTurns = undefined;
		// A handoff parked by Hold or the quiet floor must not claim words spoken after this.
		this.#deferredVoiceDelegation = undefined;
		this.#releasedReplyTurns = undefined;
		// The submitted (possibly edited) composer supersedes every transcript line heard so far.
		this.#handoffTranscript.retireAll();
		return true;
	}

	/** Explicit primary routing, independent of the voice agent's routing choice. */
	forceDelegateComposer(text: string): boolean {
		return this.#submitComposer(text, true);
	}

	/** Release one complete composer request to Iris; she may answer or delegate it. */
	submitComposer(text: string): boolean {
		return this.#submitComposer(text, false);
	}

	#submitComposer(text: string, forced: boolean): boolean {
		const message = text.trim();
		if (!message || this.#stopped) return false;
		const keywords = this.#transcriptKeywords?.();
		const visible = this.#composerText?.(false) ?? message;
		const force = stripLiveKeyword(visible, keywords?.force ?? "", true);
		const routingText = force.matched ? force.text : stripLiveKeyword(visible, keywords?.submit ?? "", true).text;
		const block = stripLiveKeyword(routingText, this.#blockDelegateKeyword);
		const voiceOnly = this.#turnsWhere(turn => turn.final && !this.#mayDelegateTurn(turn));
		const lastTurn = this.#tailTurn();
		if ((voiceOnly.length || block.matched) && Date.now() < this.#lastComposerWrite + this.#quietFloorMs())
			return false;
		const captured = this.#captureComposerExcludingTurns?.(voiceOnly.map(turn => turn.turn));
		const preserved = captured?.voiceOnlyTurns ?? voiceOnly.map(turn => turn.turn);
		const primary = voiceOnly.length
			? (captured?.text.trim() ??
				this.#turnsWhere(turn => this.#mayDelegateTurn(turn) && turn.claim === undefined)
					.map(turn => turn.text)
					.join("\n\n")
					.trim())
			: (captured?.text.trim() ?? (block.matched ? block.text : message));
		if (!this.retireComposerSpeech(preserved)) return false;
		this.#holdReleased = true;
		// A pre-submit response/route belongs to the old draft, not this released request.
		this.#suppressedResponse = false;
		this.#deferredVoiceDelegation = undefined;
		this.refreshTurnGate(false);
		for (const turn of voiceOnly) {
			if (turn === lastTurn) {
				const keywords = this.#transcriptKeywords?.();
				if (keywords) {
					const force = stripLiveKeyword(turn.text, keywords.force, true);
					turn.text = force.matched ? force.text : stripLiveKeyword(turn.text, keywords.submit, true).text;
				}
			}
			if (preserved.includes(turn.turn)) this.#deliverBlockedTurn(turn);
		}
		if (voiceOnly.length) {
			if (primary) this.#offerPendingComposer(primary, forced, captured?.receipt, captured?.routingText);
		} else if (block.matched) {
			const turn: UserLedgerTurn = {
				turn: ++this.#userLedgerTurn,
				text: primary,
				routingText,
				final: true,
				blocked: true,
				composerReceipt: captured?.receipt,
			};
			this.#putTurn(turn);
			this.#deliverBlockedTurn(turn);
		} else {
			this.#offerPendingComposer(primary, forced, captured?.receipt, captured?.routingText ?? routingText);
		}
		return true;
	}

	#offerPendingComposer(
		text: string,
		forced: boolean,
		composerReceipt?: LiveComposerReceipt,
		routingText?: string,
	): void {
		const turn: UserLedgerTurn = { turn: ++this.#userLedgerTurn, text, routingText, final: true, composerReceipt };
		this.#putTurn(turn);
		this.#latestUtterance = turn;
		if (forced || stripLiveKeyword(routingText ?? text, this.#delegationKeywords().force).matched) {
			this.#releasedReplyTurns = [];
			void this.#handleDelegation(
				{
					type: "delegation.created",
					item: { type: "delegation", target: "client", id: `forced-${crypto.randomUUID()}`, content: [] },
				},
				forced,
			).catch(cause => this.#reportFailure(toError(cause)));
			return;
		}
		this.#releasedReplyTurns = [turn.turn];
		// This context is the submitted speech itself, not narration of unrelated context.
		this.#contextSinceResponse = false;
		const labelBytes = Buffer.byteLength(
			renderPromptAsset(
				"live/operator-submitted-message.md",
				operatorSubmittedMessageTemplate,
				{ message: "" },
				{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
			),
			"utf8",
		);
		for (const part of chunkLiveContext(text, CONTEXT_CHUNK_BYTES - labelBytes)) {
			void this.#queueSend(
				buildSessionContextAppend(
					renderPromptAsset(
						"live/operator-submitted-message.md",
						operatorSubmittedMessageTemplate,
						{ message: part },
						{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
					),
				),
			);
		}
	}

	/** The voice agent finished answering: the turns it answered are its own and must not ride a
	 *  later handoff. Speech that arrived during the answer stays for a later delegation. */
	#retireAnsweredTurns(): void {
		this.#responding = false;
		const answered = this.#answeredTurns;
		this.#answeredTurns = undefined;
		if (!answered?.length) return;
		// Classified at response start: released turns, or speech addressed to Iris.
		const turns = this.#deleteTurns(turn => turn.claim === undefined && answered.includes(turn.turn));
		const text = turns
			.map(turn => turn.text)
			.join("\n\n")
			.trim();
		this.#acceptSpeech(text, false, turns);
	}

	/** Fleet feed: relay a crew IRC message onto the speakable channel for background awareness. */
	#relayCrewMessage(message: CustomMessage): void {
		const details = message.details as { from?: string; to?: string; message?: string; body?: string } | undefined;
		const from = details?.from?.trim() || "unknown crew";
		// `irc:incoming` carries `message`; the peer relay card (`irc:relay`) carries `body`.
		const raw = (details?.message ?? details?.body ?? "").trim();
		if (!raw) return;
		const body = this.#ircRelayTransform(message, raw);
		if (!body) return;
		const to = message.customType === "irc:relay" ? details?.to?.trim() : undefined;
		this.#appendSpeakable(
			to ? `Crew relay from ${from} to ${to}: ${body}` : `Crew report from ${from}: ${body}`,
			"report",
			() => this.#ircRelayAllowed(message),
		);
	}

	/**
	 * Narrate the main agent's in-progress reasoning: boundary-cut, rate-capped,
	 * explicitly labeled provisional so the voice surface can say "the main
	 * agent is currently thinking about…" without presenting it as a result.
	 */
	#relayThinkingProgress(message: AssistantMessage): void {
		if (!this.#relayGates().reasoning) return;
		let thinking = "";
		for (const block of message.content) {
			if ((block as { type?: string }).type !== "thinking") continue;
			thinking += (block as { thinking?: string }).thinking ?? "";
		}
		if (thinking.length <= this.#thinkingRelayedLength) return;
		const unsent = thinking.slice(this.#thinkingRelayedLength);
		if (unsent.length < 280) return;
		if (Date.now() - this.#lastThinkingFlushAt < this.#thinkingFlushMs) return;
		const boundary = Math.max(unsent.lastIndexOf(". "), unsent.lastIndexOf("\n"));
		if (boundary < 120) return;
		const cut = unsent.slice(0, boundary + 1).trim();
		if (!cut) return;
		this.#thinkingRelayedLength += boundary + 1;
		this.#lastThinkingFlushAt = Date.now();
		this.#appendSpeakable(
			`Main agent reasoning (live, provisional): ${cut}`,
			"thinking",
			() => this.#relayGates().reasoning,
		);
	}

	/**
	 * Append one labeled item on the speakable channel — delegation-scoped when
	 * one is active. A speakable item MUST fit a single wire chunk: independent
	 * chunks would reach the voice model as unlabeled fragments and be spoken
	 * mid-assembly (the exact failure that killed voicing final-answer chunks),
	 * so overflow is truncated at the byte cap, never split.
	 */
	#appendSpeakable(text: string, kind: HeldContextKind = "report", canDeliver: () => boolean = ALWAYS_DELIVER): void {
		const item = truncateToChunk(text);
		if (item)
			this.#deliverOrHold(kind, () => {
				if (canDeliver()) void this.#sendSpeakable(item);
			});
	}

	/**
	 * Deliver voice-triggering context now, or hold it while operator activity is recent.
	 * Held items release in order on the quiet deadline, when the voice agent starts
	 * speaking anyway, or when it delegates.
	 */
	#deliverOrHold(kind: HeldContextKind, send: () => void, onDiscard?: () => void): void {
		if (Date.now() < this.#speakableIdleDeadline) {
			if (kind === "thinking" || kind === "progress" || kind === "overflow-alert") {
				const existing = this.#heldContext.findIndex(item => item.kind === kind);
				if (existing >= 0) {
					this.#heldContext[existing]?.onDiscard?.();
					this.#heldContext[existing] = { kind, send, onDiscard };
					return;
				}
			}
			this.#heldContext.push({ kind, send, onDiscard });
			this.#trimHeldContext();
			return;
		}
		this.#releaseHeldContext();
		send();
	}

	/** Drop the oldest crew reports first so the latest thinking and progress survive the cap. */
	#trimHeldContext(): void {
		while (this.#heldContext.length > HELD_CONTEXT_CAP) {
			const oldestReport = this.#heldContext.findIndex(item => item.kind === "report");
			const evict =
				oldestReport >= 0 ? oldestReport : this.#heldContext.findIndex(item => item.kind !== "overflow-alert");
			if (evict < 0) break;
			this.#heldContext.splice(evict, 1)[0]?.onDiscard?.();
		}
	}

	/** Record composer edits as operator activity, holding voice-triggering context meanwhile. */
	noteComposerActivity(): void {
		this.#lastComposerWrite = Date.now();
		this.#holdReleased = false;

		this.refreshTurnGate(false);
		this.#markUserActivity();
		this.#scheduleTranscriptKeyword();
	}

	#keywordText(expanded = false): string | undefined {
		return this.#composerText
			? this.#composerText(expanded)
			: this.#turnsWhere(turn => turn.claim === undefined)
					.map(turn => turn.text)
					.join("\n\n");
	}

	#scheduleTranscriptKeyword(): void {
		clearTimeout(this.#transcriptKeywordTimer);
		this.#transcriptKeywordTimer = undefined;
		const keywords = this.#transcriptKeywords?.();
		if (!keywords || this.#stopped) return;
		const text = this.#keywordText();
		if (text !== this.#lastKeywordSubmission) this.#lastKeywordSubmission = undefined;
		if (!text || text === this.#lastKeywordSubmission || this.#tailTurn()?.final === false) return;
		if (
			!stripLiveKeyword(text, keywords.force, true).matched &&
			!stripLiveKeyword(text, keywords.submit, true).matched
		)
			return;
		const remaining = this.#lastComposerWrite + Math.max(keywords.silenceMs, this.#quietFloorMs()) - Date.now();
		this.#transcriptKeywordTimer = setTimeout(
			() => {
				this.#transcriptKeywordTimer = undefined;
				const current = this.#transcriptKeywords?.();
				if (!current || this.#stopped || this.#keywordText() !== text || this.#tailTurn()?.final === false) return;
				const expanded = this.#keywordText(true);
				if (!expanded) return;
				const force = stripLiveKeyword(text, current.force, true);
				const submit = stripLiveKeyword(text, current.submit, true);
				const keyword = force.matched ? current.force : current.submit;
				if (!(force.matched || submit.matched)) return;
				const message = stripLiveKeyword(expanded, keyword, true).text;
				if (!message.trim()) return;
				this.#lastKeywordSubmission = text;
				const accepted = force.matched ? this.forceDelegateComposer(message) : this.submitComposer(message);
				if (!accepted) this.#lastKeywordSubmission = undefined;
			},
			Math.max(0, remaining),
		);
	}

	#voiceTurnBlocked(): boolean {
		const keywordSubmission = Boolean(this.#transcriptKeywords?.().submit.trim());
		return (
			((this.#holdMode() || keywordSubmission) && !this.#holdReleased) ||
			Date.now() < this.#lastComposerWrite + this.#quietFloorMs()
		);
	}

	/** Holding the next input must not close native playback in the middle of an admitted reply. */
	#voiceOutputBlocked(): boolean {
		return (
			this.#voiceTurnBlocked() &&
			!this.#responding &&
			this.#releasedReplyTurns === undefined &&
			!this.#contextSinceResponse &&
			this.#outputLevel <= OUTPUT_ACTIVE_LEVEL
		);
	}

	/** Apply settings immediately, including native RTP playback (which bypasses JS transcript events). */
	refreshTurnGate(release = true): void {
		clearTimeout(this.#voiceFloorTimer);
		this.#voiceFloorTimer = undefined;
		if (this.#stopped) return;
		this.#scheduleTranscriptKeyword();
		this.#transport?.setOutputSuppressed?.(this.#voiceOutputBlocked());
		const remaining = this.#lastComposerWrite + this.#quietFloorMs() - Date.now();
		if (remaining > 0) {
			this.#voiceFloorTimer = setTimeout(() => this.refreshTurnGate(), remaining);
			return;
		}
		if (!release || this.#voiceTurnBlocked()) return;
		for (const turn of this.#turnsWhere(turn => turn.blocked === true)) this.#deliverBlockedTurn(turn);
		const pending = this.#pendingDelegation;
		if (pending) {
			void this.#dispatchPendingDelegation(pending.generation).catch(cause => this.#reportFailure(toError(cause)));
		}
		const delegation = this.#deferredVoiceDelegation;
		// A contender still waiting for its words: the parked route carries them once final.
		if (delegation) this.#finishContender(delegation, "pending");
		this.#deferredVoiceDelegation = undefined;
		if (delegation?.directAnswerTurn !== undefined) {
			const turn = this.#userTurns.get(delegation.directAnswerTurn);
			if (turn?.final && this.#isDirectAddress(turn.routingText ?? turn.text)) {
				this.#rejectDirectDelegation(delegation.event.item.id, turn.text);
			}
		} else if (delegation && this.#turnsWhere(turn => !turn.blocked && turn.claim === undefined).length > 0) {
			void this.#handleDelegation(delegation.event, false, delegation).catch(cause =>
				this.#reportFailure(toError(cause)),
			);
		} else if (delegation && !this.#seenDelegationIds.has(delegation.event.item.id)) {
			// Nothing left to hand off (the composer took the words, or a submit retired them): the voice
			// model still gets an answer instead of silence.
			this.#seenDelegationIds.add(delegation.event.item.id);
			this.#sendDelegationResult(delegation.event.item.id, this.#duplicateOutcome());
			if (this.#suppressedResponse) this.#answerSuppressedTurns();
		} else if (this.#suppressedResponse) this.#answerSuppressedTurns();
	}

	/** Only speech addressed to Iris is hers to answer; other pending speech waits for a handoff. */
	#answerSuppressedTurns(): void {
		const turns = this.#turnsWhere(
			turn =>
				turn.final &&
				!turn.blocked &&
				turn.claim === undefined &&
				this.#isDirectAddress(turn.routingText ?? turn.text),
		);
		this.#suppressedResponse = false;
		if (turns.length) {
			this.#answeredTurns = turns.map(turn => turn.turn);
			void this.sendOperatorText(turns.map(turn => turn.text).join("\n\n"), "voice");
		}
	}

	/** One labeled speakable item, guarded both now and after a hold. */
	appendSpeakableContext(
		text: string,
		kind: "report" | "thinking" | "progress" = "report",
		canDeliver: () => boolean = ALWAYS_DELIVER,
		onSettled?: () => void,
	): boolean {
		if (this.#stopped || !this.#connected || !canDeliver()) return false;
		const item = truncateToChunk(text);
		if (!item) return false;
		this.#deliverOrHold(
			kind,
			() => {
				try {
					if (canDeliver()) void this.#sendSpeakable(item);
				} finally {
					onSettled?.();
				}
			},
			onSettled,
		);
		return true;
	}

	/** Reserve one held overflow slot; the rendered batch is frozen at release. */
	appendOverflowAlertContext(
		render: () => { text: string; receiptId: number },
		canDeliver: () => boolean,
		onReceipt: (receiptId: number, accepted: boolean) => void,
	): boolean {
		if (this.#stopped || !this.#connected || !canDeliver()) return false;
		this.#deliverOrHold("overflow-alert", () => {
			if (!canDeliver()) return;
			const rendered = render();
			const item = truncateToChunk(rendered.text);
			if (!item) return;
			void this.#sendSpeakable(item).then(accepted => onReceipt(rendered.receiptId, accepted));
		});
		return true;
	}

	/** Silent awareness; commentary does not trigger speech or enter the held queue. */
	appendCommentaryContext(text: string): void {
		if (this.#stopped || !this.#connected) return;
		const item = truncateToChunk(text);
		if (!item) return;
		const delegationId = this.#activeDelegationId;
		void this.#queueSend(
			delegationId
				? this.#voiceContext(delegationId, item, "commentary")
				: buildSessionContextAppend(item, "commentary"),
		);
	}

	#sendSpeakable(item: string): Promise<boolean> {
		this.#contextSinceResponse = true;
		this.refreshTurnGate(false);
		const delegationId = this.#activeDelegationId;
		return this.#queueSend(
			delegationId
				? this.#voiceContext(delegationId, item, "speakable")
				: buildSessionContextAppend(item, "speakable"),
		);
	}

	#voiceContext(delegationId: string, text: string, channel?: LiveContextChannel): LiveClientMessage {
		const route = this.#delegationAliases.get(delegationId) ?? delegationId;
		return this.#serverDelegationIds.has(route)
			? buildDelegationContextAppend(route, text, channel)
			: buildSessionContextAppend(text, channel);
	}

	#markUserActivity(): void {
		if (this.#stopped) return;
		this.#speakableIdleDeadline = Date.now() + this.#speakableIdleMs;
		this.#speakableIdleTimer ??= setTimeout(() => this.#handleSpeakableIdle(), this.#speakableIdleMs);
	}

	#handleSpeakableIdle(): void {
		this.#speakableIdleTimer = undefined;
		if (this.#stopped) return;
		const remaining = this.#speakableIdleDeadline - Date.now();
		if (remaining > 0) {
			this.#speakableIdleTimer = setTimeout(() => this.#handleSpeakableIdle(), remaining);
			return;
		}
		this.#releaseHeldContext();
	}

	#releaseHeldContext(): void {
		clearTimeout(this.#speakableIdleTimer);
		this.#speakableIdleTimer = undefined;
		this.#speakableIdleDeadline = 0;
		if (this.#stopped) return;
		const held = this.#heldContext;
		this.#heldContext = [];
		for (const item of held) item.send();
	}

	#handleOutputLevel(level: number): void {
		if (this.#voiceOutputBlocked()) level = 0;
		const wasActive = this.#outputLevel > OUTPUT_ACTIVE_LEVEL;
		this.#outputSilenceDeadline = Date.now() + OUTPUT_SILENCE_MS;
		this.#outputSilenceTimer ??= setTimeout(() => this.#expireOutputLevel(), OUTPUT_SILENCE_MS);
		this.#outputLevel = clampLevel(level);
		this.#outputActivity.observe(this.#outputLevel);
		this.#emitLevels();
		if (this.#outputLevel > OUTPUT_ACTIVE_LEVEL) {
			if (
				this.#playbackEmptySince !== undefined &&
				(this.#holdReplyEnded || this.#deferredVoiceDelegation?.replyEnded)
			)
				this.#playbackDraining();
			// Pin playback before a subsequent composer update can re-arm input holding.
			if (!wasActive) this.#noteResponseStart();
			this.#releaseHeldContext();
		}
		if (!this.#activeDelegationId) this.#refreshAudioPhase();
	}

	#expireOutputLevel(): void {
		this.#outputSilenceTimer = undefined;
		if (this.#stopped) return;
		const remaining = this.#outputSilenceDeadline - Date.now();
		if (remaining > 0) {
			this.#outputSilenceTimer = setTimeout(() => this.#expireOutputLevel(), remaining);
			return;
		}
		this.#outputLevel = 0;
		this.#emitLevels();
		this.#transport?.setOutputSuppressed?.(this.#voiceOutputBlocked());
		if (!this.#activeDelegationId) this.#refreshAudioPhase();
	}

	#handleMicrophoneAudio(samples: Float32Array): void {
		if (this.#stopped || !this.#transport) return;
		try {
			this.#assertProviderAllowed();
		} catch (cause) {
			this.#reportFailure(toError(cause));
			return;
		}
		if (this.#muted) return;
		this.#inputLevel = microphoneLevel(samples);
		this.#emitLevels();
		this.#microphoneFrames += 1;
		// Until the native audio path has AEC, suppress likely speaker echo
		// during playback. The speaker level expires when packets stop arriving.
		const outputActive = !this.#voiceOutputBlocked() && this.#outputLevel > OUTPUT_ACTIVE_LEVEL;
		const echoThreshold = Math.max(MIN_BARGE_IN_LEVEL, this.#outputLevel * OUTPUT_ECHO_RATIO);
		if (outputActive && this.#inputLevel < echoThreshold) {
			this.#framesDroppedAtGate += 1;
			return;
		}
		if (this.#inputLevel >= MIN_BARGE_IN_LEVEL) {
			if (this.#pendingDelegation?.speechHold) this.#speechHoldOverlap = true;
			const parked = this.#deferredVoiceDelegation;
			if (parked && !parked.replyEnded) parked.overlap = true;
			// Speaking over the reply's playback tail opens (or extends) the parked settle window.
			else if (
				parked &&
				!parked.settleLapsed &&
				// An expired window stays expired; only one still open (or none yet) is extended.
				(parked.settleUntil === undefined || this.#parkedSettleOpen(parked)) &&
				this.#delegationBargeIn() &&
				this.#playbackDraining()
			)
				parked.settleUntil = Date.now() + SPEECH_SETTLE_MS;
			this.noteComposerActivity();
		}
		try {
			if (this.#transport.pushAudio(samples)) this.#framesSent += 1;
			else this.#framesDroppedAtNativeQueue += 1;
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#addTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		if (role === "user" && text.trim()) this.#markUserActivity();
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		let next: string;
		if (!current) {
			this.#startTranscriptTurn(role);
			next = text;
		} else if (wasFinal) {
			if (text === current || current.endsWith(text)) return;
			this.#startTranscriptTurn(role);
			next = text;
		} else if (text.startsWith(current)) {
			next = text;
		} else if (current.endsWith(text)) {
			next = current;
		} else {
			next = current + text;
		}
		this.#storeTranscript(role, next, false);
	}

	#finishTranscript(role: LiveTranscript["role"], text: string): void {
		if (!text) return;
		if (role === "user" && text.trim()) this.#markUserActivity();
		const current = role === "user" ? this.#userTranscript : this.#assistantTranscript;
		const wasFinal = role === "user" ? this.#userTranscriptFinal : this.#assistantTranscriptFinal;
		if (!current) {
			this.#startTranscriptTurn(role);
		} else if (wasFinal) {
			if (text === current) return;
			this.#startTranscriptTurn(role);
		}
		const next = !wasFinal && current.startsWith(text) && current.length > text.length ? current : text;
		this.#storeTranscript(role, next, true);
	}

	#startTranscriptTurn(role: LiveTranscript["role"]): void {
		if (role === "user") {
			this.#userTranscriptTurn += 1;
		} else {
			this.#assistantTranscriptTurn += 1;
		}
	}

	#storeTranscript(role: LiveTranscript["role"], text: string, final: boolean): void {
		const normalized = text.trim();
		if (!normalized) return;
		const turn = role === "user" ? this.#userTranscriptTurn : this.#assistantTranscriptTurn;
		if (role === "user") {
			this.#userTranscript = normalized;
			this.#userTranscriptFinal = final;
		} else {
			this.#assistantTranscript = normalized;
			this.#assistantTranscriptFinal = final;
		}
		if (
			this.#lastTranscript?.role === role &&
			this.#lastTranscript.turn === turn &&
			this.#lastTranscript.text === normalized &&
			this.#lastTranscript.final === final
		) {
			return;
		}
		this.#emitTranscript({ role, turn, text: normalized, final });
	}

	#ingestUserTurn(text: string, final: boolean): void {
		const normalized = text.trim();
		const retired = this.#retiredPartialTurn;
		if (retired !== undefined) {
			if (final) {
				this.#retiredPartialTurn = undefined;
				this.#handoffTranscript.userDiscard();
			}
			this.#emitUserSpeech({ role: "user", turn: retired, text: normalized, final });
			return;
		}
		// Composer dictation owns the words spoken while it records: they land once, through the
		// dictation, and never reach the composer, a handoff or the main agent's transcript. Iris
		// still hears them. Earlier pending speech is untouched.
		const startsTurn = !this.#tailTurn() || this.#tailTurn()!.final;
		if (this.#dictationTurnOpen || (normalized && startsTurn && this.#dictationRecording())) {
			// Dictated words land in the composer: they are the operator talking over the voice agent.
			// Chunks are assembled first, so a token split across chunks (`[la`, `ugh]`) stays non-speech.
			if (!this.#dictationTurnOpen) this.#dictationText = "";
			this.#dictationTurnOpen = !final;
			this.#dictationText = final ? normalized : this.#dictationText + text;
			if (this.#dictationText.trim()) {
				// Only finalized dictated words count; a partial the final corrects to noise does not.
				// Finalized dictated words take a place after the newest ledger turn; the text isn't kept.
				if (final && hasSpeechWords(this.#dictationText)) this.#dictatedAt = this.#userLedgerTurn + 0.5;
				this.#noteHeldSpeech(this.#dictationText, final);
				// Dictation has no ledger turn; it is speech begun after anything already parked.
				this.#noteParkedSpeech({ turn: this.#userLedgerTurn + 1, text: this.#dictationText, final });
			}
			if (final) this.#handoffTranscript.userDiscard();
			return;
		}
		let current = this.#tailTurn();
		if (!normalized) {
			// An empty authoritative final retracts the partial it closes.
			if (final) {
				this.#handoffTranscript.userDiscard();
				if (current && !current.final) {
					this.#settleParkedContender({ ...current, text: "", final: true });
					this.#retractPartialTurn(current);
				}
				this.#noteHeldSpeech("", true, current?.turn);
			}
			return;
		}
		if (!current || current.final) {
			current = { turn: ++this.#userLedgerTurn, text: normalized, final };
			const parked = this.#deferredVoiceDelegation;
			if (
				!final &&
				parked &&
				this.#delegationTiming() === "after-speech" &&
				this.#delegationBargeIn() &&
				this.#serverDelegationIds.has(parked.event.item.id) &&
				(!parked.replyEnded || this.#parkedFinalMayCancel(parked))
			) {
				current.overlapsParked = true;
				// A partial can be the only evidence of overlap (no qualifying mic packet). Give
				// its final the same bounded chance to cancel after the playback tail drains.
				if (parked.replyEnded) parked.settleUntil ??= Date.now() + SPEECH_SETTLE_MS;
			}
			this.#putTurn(current);
		} else if (final) {
			// turn.done is authoritative, including contractions of a partial.
			current.text = normalized;
			current.final = true;
		} else if (normalized.startsWith(current.text)) {
			current.text = normalized;
		} else if (!current.text.startsWith(normalized)) {
			// Incremental chunks carry their own leading space (" a", " bug"); a chunk without
			// one continues the previous word. Trimming it away glued words together.
			current.text += /^\s/.test(text) ? ` ${normalized}` : normalized;
		}
		this.#latestUtterance = current;
		// Only words beyond the held handoff's own claim can interrupt it.
		if (current.claim === undefined) this.#noteHeldSpeech(current.text, final, current.turn);
		this.#noteParkedSpeech(current);
		if (final) {
			const block = stripLiveKeyword(current.text, this.#blockDelegateKeyword);
			if (block.matched) {
				current.text = block.text;
				current.blocked = true;
			}
			// Blocked speech stays with Iris; only routed final text reaches the main agent's transcript.
			if (current.blocked) this.#handoffTranscript.userDiscard();
			else this.#handoffTranscript.userFinal(current.text);
			this.#settleParkedContender(current);
			this.#settleHeldContender(current);
		}
		this.#emitUserSpeech({ role: "user", turn: current.turn, text: current.text, final: current.final });
		this.noteComposerActivity();
		if (current.final && !current.blocked && this.#isDirectAddress(current.text)) {
			const pending = this.#pendingDelegation;
			if (pending && current.claim === pending.generation) {
				current.claim = undefined;
				pending.turns = pending.turns.filter(turn => turn !== current.turn);
				if (pending.turns.length > 0) {
					void this.#dispatchPendingDelegation(pending.generation).catch(cause =>
						this.#reportFailure(toError(cause)),
					);
				} else {
					this.#pendingDelivery?.cancel();
					this.#delegationGeneration += 1;
					this.#pendingDelegation = undefined;
					this.#pendingDelivery = undefined;
					this.#refreshAudioPhase();
				}
				if (this.#voiceTurnBlocked()) {
					this.#deferredVoiceDelegation = {
						event: {
							type: "delegation.created",
							item: { type: "delegation", target: "client", id: pending.id, content: [] },
						},
						directAnswerTurn: current.turn,
					};
				} else {
					this.#rejectDirectDelegation(pending.id, current.text);
				}
			}
			return;
		}
		if (current.blocked) {
			const pending = this.#pendingDelegation;
			if (pending && current.claim === pending.generation) {
				// Only the blocked words leave the handoff; the rest of its request still goes.
				current.claim = undefined;
				pending.turns = pending.turns.filter(turn => turn !== current.turn);
				if (pending.turns.length > 0) {
					void this.#dispatchPendingDelegation(pending.generation).catch(cause =>
						this.#reportFailure(toError(cause)),
					);
				} else {
					this.#pendingDelivery?.cancel();
					this.#delegationGeneration += 1;
					this.#pendingDelegation = undefined;
					this.#pendingDelivery = undefined;
					this.#refreshAudioPhase();
				}
			}
			const blocked = current;
			if (this.#voiceTurnBlocked()) {
				this.#suppressedResponse = true;
				return;
			}
			if (!blocked.text) {
				this.#deleteTurns(turn => turn === blocked);
				return;
			}
			this.#deliverBlockedTurn(blocked);
			return;
		}

		const pendingGeneration = this.#pendingDelegation?.generation;
		if (final && pendingGeneration !== undefined) {
			void this.#dispatchPendingDelegation(pendingGeneration).catch(cause => this.#reportFailure(toError(cause)));
		}
		if (
			final &&
			current.claim === undefined &&
			stripLiveKeyword(current.text, this.#delegationKeywords().force).matched
		) {
			// Re-enter the same event boundary: hold/quiet-floor gating owns this handoff too.
			current.forcedDelegationId = `keyword-${current.turn}`;
			this.#handleLiveEvent(
				{
					type: "delegation.created",
					item: { type: "delegation", target: "client", id: current.forcedDelegationId, content: [] },
				},
				false,
			);
		}
	}

	#isDirectAddress(text: string): boolean {
		return stripLiveKeyword(text, this.#delegationKeywords().suppress, false, true).matched;
	}

	#mayDelegateTurn(turn: UserLedgerTurn): boolean {
		return !turn.blocked && (!turn.final || !this.#isDirectAddress(turn.routingText ?? turn.text));
	}

	#rejectDirectDelegation(delegationId: string, text: string): void {
		this.#answeredTurns = this.#turnsWhere(
			turn => turn.final && this.#isDirectAddress(turn.routingText ?? turn.text) && turn.claim === undefined,
		).map(turn => turn.turn);
		const labelBytes = Buffer.byteLength(
			renderPromptAsset(
				"live/operator-typed-message.md",
				operatorTypedMessageTemplate,
				{ message: "", delegationRejected: true },
				{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
			),
			"utf8",
		);
		for (const part of chunkLiveContext(text, CONTEXT_CHUNK_BYTES - labelBytes)) {
			void this.#queueSend(
				this.#voiceContext(
					delegationId,
					renderPromptAsset(
						"live/operator-typed-message.md",
						operatorTypedMessageTemplate,
						{ message: part, delegationRejected: true },
						{ cwd: this.#session.sessionManager.getCwd(), kind: "notice" },
					),
				),
			);
		}
	}

	#deliverBlockedTurn(blocked: UserLedgerTurn): void {
		if (blocked.delivering) return;
		blocked.delivering = true;
		void this.sendOperatorText(blocked.text, "voice")
			.then(delivered => {
				blocked.delivering = false;
				// A manual submit may have retired this exact turn during the transport send.
				if (delivered) {
					const turns = this.#deleteTurns(turn => turn === blocked);
					if (turns.length) this.#acceptSpeech(blocked.text, false, turns, "turns");
				}
			})
			.catch(cause => this.#reportFailure(toError(cause)));
	}

	/** Drop a partial turn the recognizer withdrew, clearing its composer preview. A pending handoff
	 *  that claimed it either dispatches its remaining turns or, with none left, ends. */
	#retractPartialTurn(turn: { turn: number; claim?: number }): void {
		if (this.#latestUtterance?.turn === turn.turn) this.#latestUtterance = undefined;
		// Withdrawn words were never speech: they don't count as newer than a delivered request.
		this.#deleteTurns(entry => {
			if (entry.turn !== turn.turn) return false;
			entry.text = "";
			return true;
		});
		this.#emitUserSpeech({ role: "user", turn: turn.turn, text: "", final: true });
		const pending = this.#pendingDelegation;
		if (!pending || turn.claim !== pending.generation) return;
		pending.turns = pending.turns.filter(number => number !== turn.turn);
		if (pending.turns.length === 0) {
			this.#delegationGeneration += 1;
			this.#pendingDelegation = undefined;
			this.#pendingDelivery = undefined;
			this.#clearSpeechHold();
			this.#refreshAudioPhase();
			return;
		}
		void this.#dispatchPendingDelegation(pending.generation).catch(cause => this.#reportFailure(toError(cause)));
	}

	#recordAudioDropSummary(): void {
		const playback = this.#transport?.playbackQueueStats?.() ?? { queuedMs: 0, droppedMs: 0 };
		if (
			this.#framesDroppedAtGate === 0 &&
			this.#framesDroppedAtNativeQueue === 0 &&
			playback.droppedMs === 0 &&
			playback.queuedMs === 0
		) {
			return;
		}
		const summary = {
			captured: this.#microphoneFrames,
			sent: this.#framesSent,
			droppedAtGate: this.#framesDroppedAtGate,
			droppedAtNativeQueue: this.#framesDroppedAtNativeQueue,
			playbackQueuedMs: playback.queuedMs,
			playbackDroppedMs: playback.droppedMs,
		};
		logger.warn("Live microphone frame drops", summary);
		this.#queueTranscriptLine(
			JSON.stringify({ ts: new Date().toISOString(), type: "audio-frame-summary", ...summary }),
		);
	}

	#tailTurn(): UserLedgerTurn | undefined {
		if (this.#tailTurnNumber === undefined) return undefined;
		return this.#userTurns.get(this.#tailTurnNumber);
	}

	#putTurn(turn: UserLedgerTurn): void {
		this.#userTurns.set(turn.turn, turn);
		this.#tailTurnNumber = turn.turn;
	}

	#turnsWhere(predicate: (turn: UserLedgerTurn) => boolean): UserLedgerTurn[] {
		const matched: UserLedgerTurn[] = [];
		for (const turn of this.#userTurns.values()) {
			if (predicate(turn)) matched.push(turn);
		}
		return matched;
	}

	/** Delete matching turns and keep the tail pointing at the newest survivor. */
	#deleteTurns(predicate: (turn: UserLedgerTurn) => boolean): UserLedgerTurn[] {
		const removed: UserLedgerTurn[] = [];
		for (const turn of this.#userTurns.values()) {
			if (predicate(turn)) removed.push(turn);
		}
		for (const turn of removed) {
			this.#userTurns.delete(turn.turn);
			if (hasSpeechWords(turn.text)) this.#retiredWordsTurn = Math.max(this.#retiredWordsTurn, turn.turn);
		}
		if (this.#tailTurnNumber !== undefined && !this.#userTurns.has(this.#tailTurnNumber)) {
			this.#tailTurnNumber = undefined;
			for (const number of this.#userTurns.keys()) this.#tailTurnNumber = number;
		}
		return removed;
	}

	/**
	 * Persist one raw transcript line to the session-scoped live-transcript
	 * artifact. Recorded BEFORE UI dedupe on purpose: repeated identical
	 * utterances and VAD-split fragments must all survive — the point of this
	 * buffer is recovering utterances the voice model consumed. Serialized on a
	 * single promise tail (ordering + no double allocation); never fatal to the
	 * call; transcript text never appears in error logs (PII).
	 */
	#recordLiveTranscript(role: LiveTranscript["role"], text: string, final: boolean): void {
		if (!text.trim()) return;
		this.#queueTranscriptLine(JSON.stringify({ ts: new Date().toISOString(), role, final, text }));
	}

	#queueTranscriptLine(line: string): void {
		this.#transcriptLogChain = this.#transcriptLogChain
			.then(() => this.#appendTranscriptLine(line))
			.catch(error => {
				logger.warn("Live transcript persistence failed", { error: String(error) });
			});
	}

	async #appendTranscriptLine(line: string): Promise<void> {
		if (this.#transcriptLogPath === null) return;
		if (this.#transcriptLogPath === undefined) {
			const allocated = await this.#session.sessionManager.allocateArtifactPath();
			if (allocated.path) {
				this.#transcriptLogPath = allocated.path;
				logger.info("Live transcript artifact allocated", { id: allocated.id, path: allocated.path });
			} else {
				// Unpersisted session: keep the guarantee with a private tmp file
				// (0600, wiped with tmp) rather than silently dropping utterances —
				// but never a durable home-directory copy (voice transcripts are PII).
				const fallback = join(os.tmpdir(), `omp-live-transcript-${Date.now()}.jsonl`);
				this.#transcriptLogPath = fallback;
				logger.warn("Session has no artifact store; live transcript using tmp fallback", { path: fallback });
			}
		}
		await appendFile(this.#transcriptLogPath, `${line}\n`, { mode: 0o600 });
	}

	/** Queue one message behind earlier sends; resolves whether the transport accepted it. */
	#queueSend(message: LiveClientMessage): Promise<boolean> {
		const transport = this.#transport;
		if (!transport || this.#stopped) return Promise.resolve(false);
		const sent = this.#sendChain.then(async () => {
			if (this.#stopped) return false;
			this.#assertProviderAllowed();
			await transport.send(message);
			return true;
		});
		this.#sendChain = sent.then(
			() => {},
			cause => {
				if (!this.#stopped) this.#reportFailure(toError(cause));
			},
		);
		return sent.catch(() => false);
	}

	#refreshAudioPhase(): void {
		if (this.#stopped) return;
		if (this.#muted) {
			this.#emitPhase("muted");
		} else if (this.#activeDelegationId || (this.#pendingDelegation && !this.#pendingDelegation.speechHold)) {
			this.#emitPhase("working");
		} else if (this.#outputActivity.active) {
			this.#emitPhase("speaking");
		} else {
			this.#emitPhase("listening");
		}
	}

	#emitPhase(phase: LivePhase, force = false): void {
		if (!force && this.#phase === phase) return;
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitPhaseSafely(phase: LivePhase): void {
		this.#phase = phase;
		try {
			this.#callbacks.onPhase(phase);
		} catch {
			// Terminal callback is the final error boundary for UI failures.
		}
	}

	#emitLevels(): void {
		if (this.#inputLevel === this.#emittedInputLevel && this.#outputLevel === this.#emittedOutputLevel) return;
		const input = this.#inputLevel;
		const output = this.#outputLevel;
		try {
			this.#callbacks.onLevels(input, output);
			this.#emittedInputLevel = input;
			this.#emittedOutputLevel = output;
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitTranscript(transcript: LiveTranscript | undefined): void {
		this.#lastTranscript = transcript;
		try {
			this.#callbacks.onTranscript(transcript);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#emitUserSpeech(speech: LiveTranscript): void {
		try {
			this.#callbacks.onUserSpeech?.(speech);
		} catch (cause) {
			this.#reportFailure(toError(cause));
		}
	}

	#reportFailure(error: Error): void {
		if (this.#terminalEmitted) return;
		this.#failure = error;
		this.#emitPhaseSafely("error");
		this.#emitTerminal(error);
		void this.stop();
	}

	#emitTerminal(error?: Error): void {
		if (this.#terminalEmitted) return;
		this.#terminalEmitted = true;
		try {
			this.#callbacks.onTerminal(error);
		} catch {
			// Nothing remains above the terminal callback to receive its error.
		}
	}
}
